import { DatabaseSync } from "node:sqlite";

import { AgentName } from "@rat-king/ratking-client/name";
import { quoteMail } from "@rat-king/ratking-client/quoted-mail";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import type { HeldDelivery, Peeked } from "@rat-king/ratking-client/ratking";
import {
  activeSeats,
  isThreadName,
  markThreadGone,
  ThreadId,
} from "@rat-king/ratking-client/t3-enrollment";
import type { EnrollmentValue } from "@rat-king/ratking-client/t3-enrollment";
import {
  Clock,
  Config,
  Effect,
  FiberMap,
  FileSystem,
  Option,
  Schedule,
  Schema,
} from "effect";

import { clientLayer } from "./session.ts";
import { local, RelayFault, t3 } from "./t3-wake.ts";
import type { AcceptedWake, wakeCheck } from "./t3-wake.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const Policy = Schema.Struct({
  senders: Schema.Array(AgentName),
  wake: Schema.optionalKey(Schema.Literals(["on", "off"])),
});

const RelayConfig = Schema.fromJsonString(
  Schema.Struct({
    quietMinutes: Schema.optionalKey(PositiveInt),
    threadAllowlist: Schema.optionalKey(Schema.Array(AgentName)),
    threads: Schema.Record(AgentName, Policy),
    wakesPerHour: Schema.optionalKey(PositiveInt),
  })
);

const journal = (db: DatabaseSync) => {
  const init = local("Could not initialize T3 delivery journal", () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      name TEXT NOT NULL, settle TEXT NOT NULL, attempted INTEGER NOT NULL,
      ids TEXT NOT NULL, checks TEXT NOT NULL, receipt TEXT,
      PRIMARY KEY(name, settle)
    );
  `);
  });

  return {
    accepted: (name: string, id: string) =>
      local(
        "Could not read T3 acceptance",
        () =>
          db
            .prepare(`SELECT 1 FROM deliveries, json_each(deliveries.ids)
        WHERE name = ? AND value = ? AND receipt IS NOT NULL LIMIT 1`)
            .get(name, id) !== undefined
      ),
    backoff: (name: string, settle: string) =>
      local("Could not record T3 approval backoff", () =>
        db
          .prepare(
            "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
          )
          .run(name, settle)
      ),
    begin: (
      name: string,
      checks: NonNullable<ReturnType<typeof wakeCheck>>,
      ids: readonly string[]
    ) =>
      local(
        "Could not write T3 attempt",
        () =>
          db
            .prepare(
              "INSERT OR IGNORE INTO deliveries VALUES (?, ?, ?, ?, ?, NULL)"
            )
            .run(
              name,
              checks.settledRun,
              checks.checkedAt,
              JSON.stringify(ids),
              JSON.stringify(checks)
            ).changes === 1
      ),
    finish: (name: string, settle: string, receipt: AcceptedWake) =>
      local("Could not persist T3 acceptance", () =>
        db
          .prepare(
            "UPDATE deliveries SET receipt = ? WHERE name = ? AND settle = ?"
          )
          .run(JSON.stringify(receipt), name, settle)
      ),
    init,
    state: (name: string, now: number) =>
      local("Could not read T3 delivery journal", () => {
        const uncertain =
          db
            .prepare(
              "SELECT 1 FROM deliveries WHERE name = ? AND receipt IS NULL LIMIT 1"
            )
            .get(name) !== undefined;

        const recent = db
          .prepare(
            "SELECT COUNT(*) AS count FROM deliveries WHERE name = ? AND attempted > ?"
          )
          .get(name, now - 3_600_000);

        return {
          recent: Schema.decodeUnknownSync(
            Schema.Struct({ count: Schema.Int })
          )(recent).count,
          uncertain,
        };
      }),
  };
};

const hour = (now: number) => Math.floor(now / 3_600_000);

const inHostScope = (name: string, list: readonly string[] = []) =>
  list.length === 0 || list.includes(name);

interface HeldMail {
  readonly ack: Parameters<HeldDelivery>[1];
  readonly mail: Peeked;
}

const relaySeat = Effect.fn("T3Relay.seat")(function* relaySeat({
  thread,
  record,
  adapter,
  receipts,
  readConfig,
}: {
  readonly thread: string;
  readonly record: EnrollmentValue;
  readonly adapter: ReturnType<typeof t3>;
  readonly receipts: ReturnType<typeof journal>;
  readonly readConfig: Effect.Effect<typeof RelayConfig.Type, RelayFault>;
}) {
  const inbox = yield* Inbox;

  const ratking = yield* RatKing;

  const { name } = record;

  const held = new Map<string, HeldMail>();

  let drained = false;

  let alarmedHour = -1;

  yield* inbox.attach(name);

  const follow = inbox.follow(
    (mail, ack) =>
      Effect.sync(() => {
        drained = false;

        if (mail.received.verified) {
          held.set(mail.received.id, { ack, mail });
        }
      }),
    {
      reader: "t3-relay",
      ready: Effect.sync(() => {
        drained = true;
      }),
      retrying: Effect.sync(() => {
        drained = false;
      }),
      session: `t3-relay:${thread}`,
    }
  );

  const deliverBatch = Effect.fn("T3Relay.deliverBatch")(function* deliverBatch(
    batch: readonly HeldMail[],
    quietMs: number
  ) {
    const checks = yield* adapter.check(thread, quietMs);

    if (checks === null || !drained) {
      return true;
    }

    const ids = batch.map(({ mail }) => mail.received.id);

    if (!(yield* receipts.begin(name, checks, ids))) {
      return true;
    }

    const accepted = yield* adapter.send(
      thread,
      batch.map(({ mail }) => quoteMail(mail)).join("\n\n")
    );

    if (accepted === null) {
      yield* receipts.backoff(name, checks.settledRun);

      return true;
    }

    yield* receipts.finish(name, checks.settledRun, accepted);

    for (const { ack, mail } of batch) {
      yield* ack;

      held.delete(mail.received.id);
    }

    return true;
  });

  const pass = Effect.gen(function* pass() {
    const current = yield* adapter.projection(thread);

    if (
      current !== undefined &&
      (current.archived_at !== null || current.deleted_at !== null)
    ) {
      yield* markThreadGone(thread, record.row);

      return false;
    }

    if (!drained || current === undefined || held.size === 0) {
      return true;
    }

    for (const [id, entry] of held) {
      if (yield* receipts.accepted(name, id)) {
        yield* entry.ack;

        held.delete(id);
      }
    }

    const config = yield* readConfig;

    const policy = config.threads[name];

    if (
      policy === undefined ||
      policy.wake === "off" ||
      !inHostScope(name, config.threadAllowlist)
    ) {
      return true;
    }

    const batch = [...held.values()].filter(({ mail }) =>
      policy.senders.some((sender) => sender === mail.received.from)
    );

    if (batch.length === 0) {
      return true;
    }

    const now = yield* Clock.currentTimeMillis;

    const bar = yield* receipts.state(name, now);

    if (bar.uncertain || bar.recent >= (config.wakesPerHour ?? 6)) {
      if (alarmedHour !== hour(now)) {
        alarmedHour = hour(now);

        const summary = bar.uncertain
          ? "T3 relay acceptance uncertain; wake held"
          : "T3 relay wake cap reached; mail held";

        yield* Effect.logWarning(summary, { name });

        if (record.desk !== undefined) {
          yield* ratking
            .send(record.desk, `${summary} for ${name}.`, { summary })
            .pipe(
              Effect.tapError(() =>
                Effect.logWarning("Could not send T3 relay alarm", { name })
              ),
              Effect.ignore
            );
        }
      }

      return true;
    }

    yield* deliverBatch(batch, (config.quietMinutes ?? 15) * 60_000);

    return true;
  }).pipe(
    Effect.tapError(() =>
      Effect.logWarning("T3 relay pass failed; unsettled mail stays held", {
        name,
      })
    ),
    Effect.orElseSucceed(() => true)
  );

  yield* Effect.raceFirst(
    follow,
    pass.pipe(
      Effect.repeat(
        Schedule.spaced("15 seconds").pipe(
          Schedule.setInputType<boolean>(),
          Schedule.while(({ input }) => input)
        )
      ),
      Effect.asVoid
    )
  );
});

export const relay = Effect.gen(function* relay() {
  const configFile = yield* Config.NonEmptyString("RATKING_T3_RELAY_CONFIG");

  const state = yield* Config.NonEmptyString("STATE_DIRECTORY");

  const home = yield* Config.NonEmptyString("HOME");

  const base = yield* Config.String("T3CODE_HOME").pipe(
    Config.withDefault(`${home}/.t3`)
  );

  const executable = yield* Config.String("RATKING_T3_BINARY").pipe(
    Config.withDefault(`${home}/.local/bin/t3`)
  );

  const fs = yield* FileSystem.FileSystem;

  const readConfig = fs.readFileString(configFile).pipe(
    Effect.flatMap(Schema.decodeEffect(RelayConfig)),
    Effect.mapError(
      () =>
        new RelayFault({
          reason: "T3 relay configuration is unreadable or invalid",
        })
    )
  );

  yield* readConfig;

  const db = yield* Effect.acquireRelease(
    local(
      "Could not open the T3 delivery journal",
      () => new DatabaseSync(`${state}/wake.sqlite`)
    ),
    (handle) =>
      Effect.sync(() => {
        handle.close();
      })
  );

  const receipts = journal(db);

  yield* receipts.init;

  const adapter = t3(executable, base);

  const fibers = yield* FiberMap.make<string>();

  yield* Effect.gen(function* discover() {
    const config = yield* readConfig;

    const seats = yield* activeSeats;

    for (const [thread] of fibers) {
      if (
        !seats.some(
          (seat) => seat.thread === thread && Option.isSome(seat.record)
        )
      ) {
        yield* FiberMap.remove(fibers, thread);
      }
    }

    for (const seat of seats) {
      if (Option.isNone(seat.record) || !Schema.is(ThreadId)(seat.thread)) {
        continue;
      }

      const record = seat.record.value;

      if (
        !isThreadName(record.name) ||
        record.name.split("/").at(-1) !== record.row
      ) {
        continue;
      }

      if (!inHostScope(record.name, config.threadAllowlist)) {
        yield* FiberMap.remove(fibers, seat.thread);

        continue;
      }

      if (yield* FiberMap.has(fibers, seat.thread)) {
        continue;
      }

      yield* FiberMap.run(
        fibers,
        seat.thread,
        relaySeat({
          adapter,
          readConfig,
          receipts,
          record,
          thread: seat.thread,
        }).pipe(
          Effect.provide(clientLayer),
          Effect.catch(() =>
            Effect.logWarning("T3 reader is unavailable; will retry", {
              name: record.name,
            })
          )
        )
      );
    }
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("T3 relay cannot read its configuration or enrollments")
    ),
    Effect.repeat(Schedule.spaced("15 seconds"))
  );
}).pipe(Effect.scoped);
