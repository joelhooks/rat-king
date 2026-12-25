import { Effect, FileSystem, Path } from "effect";

import type { journal } from "./t3-journal.ts";
import { RelayFault } from "./t3-wake.ts";
import type { t3 } from "./t3-wake.ts";

const lifetime = 5 * 60_000;

const hintGap = 10 * 60_000;

interface Hint {
  readonly afterSeq: number;
  readonly arrivedAt: number;
  readonly count: number;
  readonly sender: string;
}

interface UrgentMail {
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
  new RelayFault({ reason: "Could not use the urgent mail hint folder" });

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

export const urgentHints = ({
  adapter,
  folder,
  name,
  receipts,
  thread,
}: {
  readonly adapter: Pick<ReturnType<typeof t3>, "hookSession">;
  readonly folder: HintFolder;
  readonly name: string;
  readonly receipts: Pick<ReturnType<typeof journal>, "notice" | "noted">;
  readonly thread: string;
}) => {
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
        ? "T3 relay told a running turn about urgent mail"
        : "T3 relay's urgent mail hint was taken but not shown; it will try again",
      { mail: left.ids, name }
    );
    yield* folder.remove(left.session);
    left = undefined;
    takenAt = now;
  });

  const find = Effect.fn("T3Relay.findHint")(function* find(
    urgent: readonly UrgentMail[],
    now: number
  ) {
    const news: UrgentMail[] = [];

    for (const mail of urgent) {
      if (!(yield* receipts.notice(name, shownKey(mail.id)))) {
        news.push(mail);
      }
    }

    const [first, ...others] = news;

    if (first === undefined || (now >= takenAt && now - takenAt < hintGap)) {
      return null;
    }

    const session = yield* adapter.hookSession(thread);

    if (session === null) {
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

  return Effect.fn("T3Relay.hintUrgent")(function* hintUrgent(
    urgent: readonly UrgentMail[],
    now: number
  ) {
    yield* settle(now);

    const next = yield* find(urgent, now);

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
