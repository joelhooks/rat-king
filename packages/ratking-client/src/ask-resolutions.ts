import { tid } from "@rat-king/mailbox-client";
import { Clock, Effect, FileSystem, Path, Schema } from "effect";

import { writePrivateJson } from "./directory.ts";
import { withLock } from "./lock.ts";
import { provisionLabel } from "./name.ts";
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

    const read = fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeEffect(Entries)),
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

    return { read, write };
  }
);

export const replyAttempt = (state: string, me: Owner, parent: Received) => {
  let started = false;

  const start = () =>
    Effect.sync(() => {
      started = true;
    });

  const observe = <A, E extends { readonly code: string }>(
    dispatch: Effect.Effect<A, E>
  ) => {
    if (!parent.ask) {
      return dispatch;
    }

    const mark = (value: "answered" | "uncertain") =>
      resolutions(state, me).pipe(
        Effect.flatMap((store) =>
          store.write([
            { id: parent.id, owner: me.did, sender: parent.did, state: value },
          ])
        ),
        Effect.tapError(() =>
          Effect.logWarning(
            "Local reply status not saved; verify the receipt before replying again."
          )
        ),
        Effect.ignore
      );

    return dispatch.pipe(
      Effect.tap(() => mark("answered")),
      Effect.tapError((failure) => {
        if (failure.code === "Partial") {
          return mark("answered");
        }

        return started &&
          (failure.code === "Uncertain" || failure.code === "Queued")
          ? mark("uncertain")
          : Effect.void;
      }),
      Effect.onInterrupt(() => (started ? mark("uncertain") : Effect.void))
    );
  };

  return { observe, start };
};
