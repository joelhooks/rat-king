/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC adapters. */
import { Cause, Clock, Effect, Result, Schema } from "effect";

import { standingState } from "./cell-name-state.ts";
import { IssuerStore } from "./issuer-store.ts";
import { NameCommand, NameState, Ticket } from "./name-state.ts";
import type { TicketValue } from "./name-state.ts";
import { drainTickets } from "./name-tickets.ts";
import type { TicketCells } from "./name-tickets.ts";
import type { Sql } from "./sqlite.ts";
import { MailboxStore } from "./store.ts";

const { version: Version } = NameState.fields;

const StateJson = Schema.fromJsonString(NameState);

const Request = Schema.fromJsonString(
  Schema.Struct({
    floor: Version,
    issuer: Schema.NullOr(NameState),
    target: Schema.optionalKey(Version),
  })
);

type RepairRequest = typeof Request.Type;

export interface RepairCells {
  readonly getByName: (did: string) => ReturnType<TicketCells["getByName"]> & {
    readonly repairStanding: (json: string) => Promise<string>;
  };
}

export const cellSql = (ctx: DurableObjectState): Sql => ({
  exec: (query, ...values) => ctx.storage.sql.exec(query, ...values),
  transaction: (operation) => ctx.storage.transactionSync(operation),
});

const equal = Schema.toEquivalence(NameState);

export const reasonOf = <E>(cause: Cause.Cause<E>) =>
  String(Cause.squash(cause));

const settled = (
  own: typeof NameState.Type,
  { floor, issuer, target }: RepairRequest
) =>
  target === undefined
    ? own.version > floor ||
      (own.version === 0 && floor === 0) ||
      (issuer !== null && equal(own, issuer))
    : own.version >= target;

export const repairStanding = Effect.fn("Rehearsal.repairStanding")(
  function* repairStanding(sql: Sql, json: string) {
    const wanted = yield* Schema.decodeEffect(Request)(json);
    const { floor, issuer, target } = wanted;
    const store = yield* MailboxStore;
    const now = yield* Clock.currentTimeMillis;

    const state = yield* store.standingTransaction(now, (tx, stage) => {
      const own = standingState(sql, tx);

      if (settled(own, wanted)) {
        return own;
      }

      if (issuer !== null && issuer.version > own.version) {
        tx.setRetirement(issuer.retirement ?? undefined);
      }

      sql.exec(
        "INSERT INTO name_revision VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET version=excluded.version",
        target === undefined ? Math.max(floor, own.version) : target - 1,
        now
      );

      return stage();
    });

    return yield* Schema.encodeEffect(StateJson)(state);
  }
);

export const planRepair = (sql: Sql, watermark: string) => {
  sql.transaction(() => {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS standing_repair (did TEXT PRIMARY KEY, tries INTEGER NOT NULL, reason TEXT NOT NULL, version INTEGER)"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS standing_repair_seed (singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark TEXT NOT NULL, repaired INTEGER NOT NULL)"
    );

    const planned = [
      ...sql.exec(
        "INSERT INTO standing_repair_seed VALUES (1,?,0) ON CONFLICT(singleton) DO UPDATE SET watermark=excluded.watermark,repaired=0 WHERE excluded.watermark<>standing_repair_seed.watermark RETURNING singleton",
        watermark
      ),
    ];

    if (planned.length !== 0) {
      sql.exec("DELETE FROM standing_repair");
      sql.exec(
        "INSERT INTO standing_repair SELECT did,0,'Standing ticket is still pending',CASE WHEN did IN (SELECT did FROM pending_ops) THEN -1 WHEN seeded=1 THEN name_state.version END FROM (SELECT did FROM names UNION SELECT did FROM name_state UNION SELECT did FROM pending_ops) LEFT JOIN name_state USING(did)"
      );
    }
  });
};

const Progress = Schema.Struct({
  remaining: Schema.Int,
  repaired: Schema.Int,
});

export const repairProgress = (sql: Sql) => {
  const [row] = sql.exec(
    "SELECT repaired,(SELECT count(*) FROM standing_repair) AS remaining FROM standing_repair_seed"
  );

  return Schema.decodeUnknownSync(Progress)(row);
};

export const remainingRepairs = (sql: Sql) => repairProgress(sql).remaining;

const PendingRow = Schema.Struct({
  floor: Schema.Int,
  payload: Schema.fromJsonString(Ticket),
});

const equalRetirement = Schema.toEquivalence(NameState.fields.retirement);

const request = (
  { command, compensation, expectedVersion }: TicketValue,
  floor: number,
  issuer: RepairRequest["issuer"]
): RepairRequest => {
  const target = compensation?.version ?? expectedVersion;

  const applied =
    floor === target + 1 &&
    compensation === undefined &&
    issuer !== null &&
    NameCommand.guards.Retire(command) &&
    equalRetirement(issuer.retirement, command.retirement);

  return floor > target && !applied
    ? { floor, issuer }
    : { floor, issuer, target };
};

const StalledRow = Schema.Struct({ did: Schema.String });

const QueuedRow = Schema.Struct({ ...StalledRow.fields, floor: Schema.Int });

const Tried = Schema.Struct({ reason: Schema.String, tries: Schema.Int });

const Finished = Schema.Struct({ version: Schema.NullOr(Schema.Int) });

const stuckAfter = 10;

const answered = <A>(call: () => Promise<A>) =>
  Effect.promise(call).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die("Mailbox did not answer within 10 seconds"),
    })
  );

const stalled = Effect.fn("Rehearsal.stalled")(function* stalled(
  sql: Sql,
  did: string,
  latest: string
) {
  const [row] = [
    ...sql.exec(
      "UPDATE standing_repair SET tries=tries+1,reason=COALESCE(NULLIF(?,''),reason) WHERE did=? RETURNING reason,tries",
      latest,
      did
    ),
  ];

  if (row === undefined) {
    return;
  }

  const { reason, tries } = yield* Schema.decodeUnknownEffect(Tried)(row);

  if (tries % stuckAfter === 0) {
    yield* Effect.logWarning("REHEARSAL_STANDING_STUCK", { did, reason });
  }
});

const ask = Effect.fn("Rehearsal.askMailbox")(function* askMailbox(
  cells: RepairCells,
  did: string,
  wanted: RepairRequest
) {
  const json = yield* Schema.encodeEffect(Request)(wanted);

  const reply = yield* answered(() =>
    cells.getByName(did).repairStanding(json)
  );

  return yield* Schema.decodeEffect(StateJson)(reply);
});

const observed = Effect.fn("Rehearsal.observed")(function* observed(
  did: string
) {
  const store = yield* IssuerStore;

  return yield* store.transaction((tx) => tx.observation(did) ?? null);
});

const align = Effect.fn("Rehearsal.alignTickets")(function* alignTickets(
  sql: Sql,
  cells: RepairCells
) {
  const now = yield* Clock.currentTimeMillis;

  const tickets = Array.from(
    sql.exec(
      "SELECT payload,COALESCE(name_state.version,0) AS floor FROM pending_ops JOIN standing_repair USING(did) LEFT JOIN name_state USING(did) ORDER BY did"
    ),
    (row) => Schema.decodeUnknownSync(PendingRow)(row)
  );

  const reasons = new Map<string, string>();

  yield* Effect.forEach(
    tickets,
    ({ floor, payload }) =>
      observed(payload.did).pipe(
        Effect.flatMap((issuer) =>
          ask(cells, payload.did, request(payload, floor, issuer))
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            reasons.set(payload.did, reasonOf(cause));
            sql.exec(
              "UPDATE pending_ops SET next_at=? WHERE did=?",
              now + 60_000,
              payload.did
            );
          })
        )
      ),
    { concurrency: 8, discard: true }
  );

  return reasons;
});

const drain = Effect.fn("Rehearsal.drainTickets")(function* drain(
  cells: RepairCells,
  reasons: Map<string, string>
) {
  const store = yield* IssuerStore;
  const context = yield* Effect.context();
  const run = Effect.runPromiseWith(context);
  const failed = new Map<string, string>();
  let claimed: readonly TicketValue[] = [];

  const relay = <A>(did: string, call: () => Promise<A>) =>
    run(
      answered(call).pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            failed.set(did, reasonOf(cause));
          })
        )
      )
    );

  const watched = IssuerStore.of({
    ...store,
    transaction: (operation) =>
      store.transaction((tx) =>
        operation({
          ...tx,
          dueTickets: (now) => {
            claimed = tx.dueTickets(now);

            return claimed;
          },
        })
      ),
  });

  const results = yield* drainTickets({
    getByName: (did) => ({
      applyStandingTicket: (json) =>
        relay(did, () => cells.getByName(did).applyStandingTicket(json)),
      standing: () => relay(did, () => cells.getByName(did).standing()),
      standingRevision: () => cells.getByName(did).standingRevision(),
    }),
  }).pipe(Effect.provideService(IssuerStore, watched));

  for (const [index, { did, successorCheck }] of claimed.entries()) {
    const result = results[index];

    if (result !== undefined && Result.isFailure(result)) {
      reasons.set(
        did,
        failed.get(did) ??
          failed.get(successorCheck?.did ?? did) ??
          String(result.failure)
      );
    }
  }
});

const reconcile = Effect.fn("Rehearsal.reconcile")(function* reconcile(
  sql: Sql,
  cells: RepairCells,
  { did, floor }: typeof QueuedRow.Type
) {
  const store = yield* IssuerStore;
  const before = yield* observed(did);
  const reply = yield* ask(cells, did, { floor, issuer: before });

  yield* store.transaction((tx) => {
    if (reply.version > 0) {
      tx.observe(reply);
      const current = tx.observation(did);

      if (current === undefined) {
        throw new Error("Standing changed during repair");
      }

      if (current.retirement !== null) {
        tx.retire({ ...current.retirement, did });
      } else if (before !== null && before.retirement !== null) {
        tx.unretire(before.retirement.name, before.retirement.retiredAt);
      }
    }

    const [planned] = [
      ...sql.exec(
        "DELETE FROM standing_repair WHERE did=? RETURNING version",
        did
      ),
    ];

    if (
      planned !== undefined &&
      Schema.decodeUnknownSync(Finished)(planned).version !==
        (tx.observation(did)?.version ?? null)
    ) {
      sql.exec("UPDATE standing_repair_seed SET repaired=repaired+1");
    }
  });
});

export const repairTick = Effect.fn("Rehearsal.repairTick")(
  function* repairTick(sql: Sql, cells: RepairCells) {
    if (remainingRepairs(sql) === 0) {
      return 0;
    }

    const reasons = yield* align(sql, cells);
    yield* drain(cells, reasons);

    const pending = Array.from(
      sql.exec("SELECT did FROM standing_repair JOIN pending_ops USING(did)"),
      (row) => Schema.decodeUnknownSync(StalledRow)(row)
    );

    yield* Effect.forEach(
      pending,
      ({ did }) => stalled(sql, did, reasons.get(did) ?? ""),
      { discard: true }
    );

    const queued = Array.from(
      sql.exec(
        "SELECT did,COALESCE(name_state.version,0) AS floor FROM standing_repair LEFT JOIN name_state USING(did) WHERE did NOT IN (SELECT did FROM pending_ops) ORDER BY tries,did LIMIT 64"
      ),
      (row) => Schema.decodeUnknownSync(QueuedRow)(row)
    );

    yield* Effect.forEach(
      queued,
      (row) =>
        reconcile(sql, cells, row).pipe(
          Effect.catchCause((cause) => stalled(sql, row.did, reasonOf(cause)))
        ),
      { concurrency: 8, discard: true }
    );

    return remainingRepairs(sql);
  }
);
