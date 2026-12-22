import { refuse, textDigest } from "@rat-king/alchemy-nest/plan-tools";
import { Snapshot } from "@rat-king/mailbox/replica";
import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Path,
  Schema,
  Semaphore,
} from "effect";

import type { Change } from "./events.ts";

export class CellFault extends Schema.TaggedError<CellFault>()("CellFault", {
  reason: Schema.String,
  retry: Schema.Boolean,
}) {
  override get message(): string {
    return this.reason;
  }
}

export const fault = (reason: string) => new CellFault({ reason, retry: true });

export const stateFault = (reason: string) =>
  new CellFault({ reason, retry: false });

const Hold = Schema.fromJsonString(
  Schema.Struct({
    reason: Schema.String,
    sampled: Schema.Int,
    scope: Schema.String,
    watermark: Schema.NullOr(Snapshot.fields.watermark),
  })
);

interface Held {
  readonly attempts: number;
  readonly due: number;
  readonly reason: string;
  readonly retry: boolean;
  readonly sampled: number;
  readonly scope: string;
  readonly watermark: string | null;
}

const longest = 60;

export const later = (left: string | null, right: string | null) =>
  left === null || (right !== null && right > left) ? right : left;

export const openHolds = Effect.fn("Replica.holds")(function* openHolds(
  root: string,
  delay: Duration.Input
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(root, "held");
  const held = new Map<string, Held>();
  const flights = new Map<string, Change[]>();
  const lock = yield* Semaphore.make(1);

  const exclusive = <A, E, R>(change: Effect.Effect<A, E, R>) =>
    lock.withPermit(change);

  const file = (scope: string) => path.join(dir, textDigest(scope));
  const pause = Duration.toMillis(delay);
  yield* fs.makeDirectory(dir, { mode: 0o700, recursive: true });

  for (const name of yield* fs.readDirectory(dir)) {
    const hold = yield* Schema.decodeEffect(Hold)(
      yield* fs.readFileString(path.join(dir, name))
    ).pipe(Effect.mapError(() => refuse("Unreadable held cell")));

    held.set(hold.scope, { ...hold, attempts: 0, due: 0, retry: true });
  }

  const save = Effect.fn("Replica.saveHold")(function* save(next: Held) {
    const tmp = yield* fs.makeTempFileScoped({ directory: root });
    const { reason, sampled, scope, watermark } = next;
    yield* fs.writeFileString(
      tmp,
      yield* Schema.encodeEffect(Hold)({
        reason,
        sampled,
        scope,
        watermark,
      }).pipe(Effect.orDie),
      { mode: 0o600 }
    );
    yield* fs.rename(tmp, file(scope));
    held.set(scope, next);
  }, Effect.scoped);

  const clear = Effect.fn("Replica.clearHold")(function* clear(scope: string) {
    flights.delete(scope);

    if (held.has(scope)) {
      yield* fs.remove(file(scope));
      held.delete(scope);
      yield* Effect.log("REPLICA_RELEASED", { scope });
    }
  });

  return {
    begin: (scope: string) =>
      exclusive(
        Effect.sync(() => {
          flights.set(scope, []);

          return held.get(scope)?.watermark ?? null;
        })
      ),
    clear: (scope: string) => exclusive(clear(scope)),
    due: (now: number) =>
      [...held.values()].filter((hold) => hold.retry && hold.due <= now),
    get: (scope: string) => held.get(scope),
    hold: Effect.fn("Replica.hold")(function* hold(
      scope: string,
      problem: Pick<CellFault, "reason" | "retry">,
      seen: Pick<Held, "sampled" | "watermark">
    ) {
      flights.delete(scope);
      const old = held.get(scope);
      const { reason, retry } = old?.retry === false ? old : problem;
      const attempts = old === undefined ? 0 : old.attempts + 1;
      const now = yield* Clock.currentTimeMillis;
      yield* save({
        attempts,
        due: now + pause * Math.min(2 ** attempts, longest),
        reason,
        retry,
        sampled: old?.sampled ?? seen.sampled,
        scope,
        watermark: later(old?.watermark ?? null, seen.watermark),
      });
      yield* Effect.logError("REPLICA_HELD", { reason, retry, scope });
    }, exclusive),
    raise: Effect.fn("Replica.raiseHold")(function* raise(
      scope: string,
      watermark: string | null,
      cuts: readonly Change[]
    ) {
      const hold = held.get(scope);

      if (hold === undefined) {
        return false;
      }

      if (later(hold.watermark, watermark) !== hold.watermark) {
        yield* save({ ...hold, watermark });
      }

      flights.get(scope)?.push(...cuts);

      return true;
    }, exclusive),
    release: Effect.fn("Replica.releaseHold")(function* release(scope: string) {
      const missed = flights.get(scope);

      if (missed === undefined) {
        return [];
      }

      if (missed.length > 0) {
        flights.set(scope, []);

        return missed;
      }

      yield* clear(scope);

      return [];
    }, exclusive),
    size: () => held.size,
  };
});
