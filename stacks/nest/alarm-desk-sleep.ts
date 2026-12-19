import { Console, Effect, Result, Schema } from "effect";

import {
  SLEEP_DROP_MAX_BYTES,
  SLEEP_DROP_SUFFIX,
  SleepDrop,
  SleepDropId,
  sleepDropIssuedAt,
} from "../../packages/ratking-client/src/desk-wake.ts";
import type { SleepDropValue } from "../../packages/ratking-client/src/desk-wake.ts";
import { inspectInboxFile, readInboxDirectory } from "./maintenance-inbox.ts";

export const SLEEP_DROP_MAX_AGE_MS = 4 * 3_600_000;

const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const MAX_DROPS_PER_CYCLE = 64;

const decodeSleepDrop = Schema.decodeOption(Schema.fromJsonString(SleepDrop));

const validId = Schema.is(SleepDropId);

export type SleepDropReading =
  | { readonly id: string; readonly drop: SleepDropValue }
  | { readonly id: string; readonly refused: string };

export const sleepDropCandidates = (
  files: readonly string[],
  seen: ReadonlySet<string>,
  now: number
) =>
  files
    .flatMap((file) => {
      const id = file.slice(0, -SLEEP_DROP_SUFFIX.length);

      if (!file.endsWith(SLEEP_DROP_SUFFIX) || !validId(id) || seen.has(id)) {
        return [];
      }

      const issued = sleepDropIssuedAt(id);

      return issued > now + MAX_CLOCK_SKEW_MS ||
        now - issued > SLEEP_DROP_MAX_AGE_MS
        ? []
        : [{ file, id }];
    })
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .slice(0, MAX_DROPS_PER_CYCLE);

export interface SleepInbox {
  readonly alarmGid: number | undefined;
  readonly inbox: { readonly operatorUid: number; readonly path: string };
}

export const readSleepDrops = Effect.fn("Alarm.readSleepDrops")(
  function* readSleepDrops(
    config: SleepInbox,
    seen: ReadonlySet<string>,
    now: number
  ) {
    const { files, gid } = yield* readInboxDirectory(config);

    return yield* Effect.forEach(
      sleepDropCandidates(files, seen, now),
      ({ file, id }) =>
        inspectInboxFile(
          `${config.inbox.path}/${file}`,
          config.inbox.operatorUid,
          gid,
          (text) => decodeSleepDrop(text, { onExcessProperty: "error" }),
          SLEEP_DROP_MAX_BYTES
        ).pipe(
          Effect.map((inspected): SleepDropReading => {
            if (inspected === null) {
              return { id, refused: "wrong owner, group or mode" };
            }

            if (Result.isFailure(inspected)) {
              return { id, refused: inspected.failure };
            }

            return inspected.success.id === id
              ? { drop: inspected.success, id }
              : { id, refused: "drop id does not match its filename" };
          })
        )
    );
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("4 seconds"),
      Effect.tapError(() =>
        Console.log(
          JSON.stringify({
            action: "inbox_unavailable",
            source: "desk_wake",
          })
        )
      ),
      Effect.orElseSucceed((): readonly SleepDropReading[] => [])
    )
);
