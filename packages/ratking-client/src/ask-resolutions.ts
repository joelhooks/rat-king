import { tid } from "@rat-king/mailbox-client";
import { Clock, Effect, FileSystem, Path, Predicate, Schema } from "effect";

import { Settings } from "./config.ts";
import { writePrivateJson } from "./directory.ts";
import { withLock } from "./lock.ts";
import { provisionLabel } from "./name.ts";
import { sentBy } from "./sent.ts";
import type { Received } from "./threads.ts";

const Resolution = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  sender: Schema.String,
  state: Schema.Literals(["answered", "dismissed", "uncertain"]),
});

type ResolutionValue = typeof Resolution.Type;

const Entries = Schema.fromJsonString(Schema.Array(Resolution));

export interface Owner {
  readonly name: string;
  readonly did: string;
}

export const cutoff = Clock.currentTimeMillis.pipe(
  Effect.map((now) => tid(now - 14 * 86_400_000, 0))
);

const same = (a: ResolutionValue, b: ResolutionValue) =>
  a.owner === b.owner && a.sender === b.sender && a.id === b.id;

export const resolutions = Effect.fn("LocalAsks.resolutions")(
  function* resolutions(state: string, me: Owner) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const label = provisionLabel(me.name);
    const file = path.join(state, "dismissed", `${label}.json`);

    const checked = fs.readFileString(file).pipe(
      Effect.catchTag("PlatformError", (failure) =>
        Predicate.isTagged(failure.reason, "NotFound")
          ? Effect.succeed("[]")
          : Effect.fail(failure)
      ),
      Effect.flatMap(Schema.decodeEffect(Entries))
    );

    const read = checked.pipe(
      Effect.orElseSucceed((): readonly ResolutionValue[] => [])
    );

    const write = (items: readonly ResolutionValue[]) =>
      withLock(
        path.join(state, "locks"),
        `dismissed-${label}`,
        Effect.gen(function* update() {
          const rows = yield* read;
          const since = yield* cutoff;
          const next = rows.filter((row) => row.id >= since);

          for (const item of items) {
            const index = next.findIndex((row) => same(row, item));

            if (index !== -1 && next[index]?.state !== "uncertain") {
              return false;
            }

            if (index !== -1) {
              next.splice(index, 1);
            }

            next.push(item);
          }

          yield* writePrivateJson(
            file,
            yield* Schema.encodeEffect(Entries)(next)
          );

          return true;
        })
      );

    return { checked, read, write };
  }
);

export type AnswerPolicy = "answered" | "open" | "unchanged" | "unknown";

export const answerPolicy = Effect.fn("LocalAsks.answerPolicy")(
  function* answerPolicy(
    me: Owner,
    parent: Received | undefined,
    id: string,
    sender: string,
    quiet: boolean
  ) {
    if (parent === undefined || parent.did !== sender || parent.id !== id) {
      return "unknown" as const;
    }

    if (!parent.ask) {
      return "unchanged" as const;
    }

    if (parent.directAsk !== true || id < (yield* cutoff)) {
      return "unknown" as const;
    }

    if (parent.answered) {
      return "answered" as const;
    }

    const { state } = yield* Settings;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const directory = path.join(state, "locks");

    const claim = path.join(
      directory,
      `answer-${provisionLabel(me.name)}-${id}`
    );

    yield* fs.makeDirectory(directory, { mode: 0o700, recursive: true });
    yield* Effect.acquireRelease(fs.makeDirectory(claim, { mode: 0o700 }), () =>
      fs.remove(claim, { recursive: true }).pipe(Effect.ignore)
    );

    if (!quiet) {
      return "unchanged" as const;
    }

    const store = yield* resolutions(state, me);

    const row = (yield* store.checked).find(
      (entry) =>
        entry.owner === me.did && entry.sender === sender && entry.id === id
    );

    if (row?.state === "answered") {
      return "answered" as const;
    }

    if (row !== undefined) {
      return row.state === "uncertain"
        ? ("unknown" as const)
        : ("unchanged" as const);
    }

    const prior = (yield* sentBy(me.name)).some(
      (record) =>
        record.from === me.name &&
        record.replyTo === id &&
        record.to === parent.from
    );

    return prior ? ("answered" as const) : ("open" as const);
  },
  Effect.orElseSucceed((): AnswerPolicy => "unknown")
);

export const replyAttempt = (
  state: string,
  me: Owner,
  parent: {
    readonly ask: boolean;
    readonly id: string;
    readonly did?: string;
    readonly requireDid?: string;
    readonly namedDid?: string;
  }
) => {
  let recipient: string | undefined;

  const start = (_id: string, did: string) =>
    Effect.sync(() => {
      if (parent.requireDid === undefined || parent.requireDid === did) {
        recipient = did;
      }
    });

  const observe = <A, E extends { readonly code: string }>(
    dispatch: Effect.Effect<A, E>
  ) => {
    if (!parent.ask) {
      return dispatch;
    }

    const mark = (value: "answered" | "uncertain") => {
      if (recipient === undefined) {
        return Effect.void;
      }

      const senders =
        parent.did === undefined
          ? [...new Set([recipient, parent.namedDid ?? recipient])]
          : [parent.did];

      return resolutions(state, me).pipe(
        Effect.flatMap((store) =>
          store.write(
            senders.map((sender) => ({
              id: parent.id,
              owner: me.did,
              sender,
              state: value,
            }))
          )
        ),
        Effect.tapError(() =>
          Effect.logWarning(
            "Local reply status not saved; verify the receipt before replying again."
          )
        ),
        Effect.ignore
      );
    };

    return dispatch.pipe(
      Effect.tap(() => mark("answered")),
      Effect.tapError((failure) => {
        if (failure.code === "Partial") {
          return mark("answered");
        }

        return failure.code === "Uncertain" || failure.code === "Queued"
          ? mark("uncertain")
          : Effect.void;
      }),
      Effect.onInterrupt(() => mark("uncertain"))
    );
  };

  return { observe, start };
};
