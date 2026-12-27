import { Effect, FileSystem, Path, Predicate } from "effect";

import type { journal } from "./t3-journal.ts";
import { RelayFault } from "./t3-wake.ts";
import type { t3 } from "./t3-wake.ts";

const lifetime = 5 * 60_000;

const hintGap = 10 * 60_000;

const lookGap = 60_000;

const askPatience = 30 * 60_000;

interface Hint {
  readonly afterSeq: number;
  readonly arrivedAt: number;
  readonly count: number;
  readonly sender: string;
}

export interface WaitingMail {
  readonly ask: boolean;
  readonly id: string;
  readonly seenAt: number;
  readonly sender: string;
  readonly seq: number;
}

const shownKey = (id: string) => `hinted:${id}`;

const shortName = (sender: string) =>
  sender.replaceAll(/[^\w/-]/gu, "").slice(0, 64);

const seconds = (ms: number) => Math.floor(ms / 1000);

const hintFault = () =>
  new RelayFault({ reason: "Could not use the mail hint folder" });

export const hintFolder = Effect.fn("T3Relay.hintFolder")(function* hintFolder(
  state: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(state, "hints");

  const fileFor = (session: string) => path.join(folder, session);

  const markerFor = (session: string) => path.join(folder, `.${session}.shown`);

  return {
    leave: (session: string, hint: Hint, now: number) =>
      Effect.gen(function* leaveHint() {
        const next = path.join(folder, `.${session}.next`);

        yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
        yield* fs.writeFileString(
          next,
          `${seconds(now + lifetime)} ${hint.count} ${seconds(hint.arrivedAt)} ${hint.afterSeq} ${shortName(hint.sender)}\n`,
          { mode: 0o600 }
        );
        yield* fs.remove(markerFor(session), { force: true });
        yield* fs.rename(next, fileFor(session));
      }).pipe(Effect.mapError(hintFault)),
    remove: (session: string) =>
      fs
        .remove(fileFor(session), { force: true })
        .pipe(
          Effect.andThen(fs.remove(markerFor(session), { force: true })),
          Effect.mapError(hintFault)
        ),
    reset: fs
      .remove(folder, { force: true, recursive: true })
      .pipe(Effect.mapError(hintFault)),
    state: (session: string) =>
      Effect.gen(function* hintState() {
        if (yield* fs.exists(fileFor(session))) {
          return "waiting" as const;
        }

        return (yield* fs.exists(markerFor(session)))
          ? ("shown" as const)
          : ("gone" as const);
      }).pipe(Effect.mapError(hintFault)),
  };
});

export type HintFolder = Pick<
  Effect.Success<ReturnType<typeof hintFolder>>,
  "leave" | "remove" | "state"
>;

type Seen = Effect.Success<ReturnType<ReturnType<typeof t3>["mailSeen"]>>;

export const turnHints = ({
  adapter,
  folder,
  name,
  receipts,
  replies,
  thread,
}: {
  readonly adapter: Pick<ReturnType<typeof t3>, "hookSession" | "mailSeen">;
  readonly folder: HintFolder;
  readonly name: string;
  readonly receipts: Pick<ReturnType<typeof journal>, "notice" | "noted">;
  readonly replies: Effect.Effect<readonly { readonly replyTo?: string }[]>;
  readonly thread: string;
}) => {
  let lookedAt = Number.NEGATIVE_INFINITY;

  let answered: ReadonlySet<string> = new Set();

  let seen: ReadonlyMap<string, "listed" | "opened" | "unseen"> = new Map();

  const isLate = ({ ask, id, seenAt }: WaitingMail, now: number) =>
    ask && seen.get(id) === "listed" && now - seenAt >= askPatience;

  const isNews = (mail: WaitingMail, now: number) =>
    (seen.get(mail.id) ?? "unseen") === "unseen" ||
    (isLate(mail, now) && !answered.has(mail.id));

  const look = Effect.fn("T3Relay.lookForSeen")(function* look(
    news: readonly WaitingMail[],
    now: number
  ) {
    const found = yield* adapter
      .mailSeen(
        thread,
        Math.min(...news.map(({ seenAt }) => seenAt)),
        news.map(({ id }) => id)
      )
      .pipe(Effect.orElseSucceed((): Seen => new Map()));

    seen = new Map([
      ...seen,
      ...news.map(
        ({ id }) => [id, found.get(id) ?? seen.get(id) ?? "unseen"] as const
      ),
    ]);

    if (news.some((mail) => isLate(mail, now))) {
      answered = new Set(
        (yield* replies).flatMap(({ replyTo }) =>
          replyTo === undefined ? [] : [replyTo]
        )
      );
    }

    lookedAt = now;
  });

  const unseen = Effect.fn("T3Relay.unseenMail")(function* unseen(
    waiting: readonly WaitingMail[],
    now: number
  ) {
    const ids = new Set(waiting.map(({ id }) => id));

    seen = new Map([...seen].filter(([id]) => ids.has(id)));

    const news = waiting.filter((mail) => isNews(mail, now));

    if (
      news.length > 0 &&
      (now < lookedAt ||
        now - lookedAt >= lookGap ||
        news.some(
          (mail) =>
            !seen.has(mail.id) || isLate(mail, now) !== isLate(mail, lookedAt)
        ))
    ) {
      yield* look(news, now);
    }

    return news.filter((mail) => isNews(mail, now));
  });

  let left:
    | { readonly ids: readonly string[]; readonly session: string }
    | undefined;

  let takenAt = Number.NEGATIVE_INFINITY;

  const settle = Effect.fn("T3Relay.settleHint")(function* settle(now: number) {
    if (left === undefined) {
      return;
    }

    const state = yield* folder.state(left.session);

    if (state === "waiting") {
      return;
    }

    if (state === "shown") {
      for (const id of left.ids) {
        yield* receipts.noted(name, shownKey(id));
      }
    }

    yield* Effect.logInfo(
      state === "shown"
        ? "T3 relay told a running turn about waiting mail"
        : "T3 relay's mail hint was taken but not shown; it will try again",
      { mail: left.ids, name }
    );
    yield* folder.remove(left.session);
    left = undefined;
    takenAt = now;
  });

  const find = Effect.fn("T3Relay.findHint")(function* find(
    waiting: readonly WaitingMail[],
    skipSeen: boolean,
    now: number
  ) {
    const untold: WaitingMail[] = [];

    for (const mail of waiting) {
      if (!(yield* receipts.notice(name, shownKey(mail.id)))) {
        untold.push(mail);
      }
    }

    if (untold.length === 0 || (now >= takenAt && now - takenAt < hintGap)) {
      return null;
    }

    const session = yield* adapter.hookSession(thread);

    if (session === null) {
      return null;
    }

    const news = skipSeen ? yield* unseen(untold, now) : untold;

    const [first, ...others] = news;

    if (first === undefined) {
      return null;
    }

    let oldest = first;

    for (const mail of others) {
      oldest = mail.seq < oldest.seq ? mail : oldest;
    }

    return {
      hint: {
        afterSeq: oldest.seq - 1,
        arrivedAt: oldest.seenAt,
        count: news.length,
        sender: oldest.sender,
      },
      ids: news.map(({ id }) => id),
      session,
    };
  });

  return Effect.fn("T3Relay.hintTurn")(function* hintTurn(
    waiting: readonly WaitingMail[],
    skipSeen: boolean,
    now: number
  ) {
    yield* settle(now);

    const next = yield* find(waiting, skipSeen, now);

    if (left !== undefined && left.session !== next?.session) {
      yield* folder.remove(left.session);
      left = undefined;
    }

    if (next !== null) {
      yield* folder.leave(next.session, next.hint, now);
      left = next;
    }
  });
};

const codePlace = /^\s+at .*?(?<place>[\w.-]+\.[cm]?[jt]s:\d+):\d+\)?$/u;

export const crashCause = (error: Error) => {
  const [message = "", name = "", stack = ""] = [
    error.message,
    error.name,
    error.stack,
  ].map((part) => (Predicate.isString(part) ? part : ""));

  const places = stack
    .slice(stack.indexOf(message) + message.length)
    .split("\n")
    .filter((line) => !line.includes("node_modules"))
    .flatMap((line) => codePlace.exec(line)?.groups?.place ?? [])
    .slice(0, 3);

  return [
    /^\w{1,40}$/u.test(name) ? name : "Error",
    ...(places.length === 0 ? [] : ["at", places.join(", ")]),
  ].join(" ");
};
