/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC adapters. */
import { Clock, Effect, Schema } from "effect";

import { standingState } from "./cell-name-state.ts";
import { IssuerStore } from "./issuer-store.ts";
import { NameCommand, NameState, Ticket } from "./name-state.ts";
import type { TicketValue } from "./name-state.ts";
import { drainTickets, mailboxCall } from "./name-tickets.ts";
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
      "CREATE TABLE IF NOT EXISTS standing_repair (did TEXT PRIMARY KEY, tries INTEGER NOT NULL)"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS standing_repair_seed (singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark TEXT NOT NULL)"
    );

    const planned = [
      ...sql.exec(
        "INSERT INTO standing_repair_seed VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET watermark=excluded.watermark WHERE excluded.watermark<>standing_repair_seed.watermark RETURNING singleton",
        watermark
      ),
    ];

    if (planned.length !== 0) {
      sql.exec("DELETE FROM standing_repair");
      sql.exec(
        "INSERT INTO standing_repair SELECT did,0 FROM names UNION SELECT did,0 FROM name_state UNION SELECT did,0 FROM pending_ops"
      );
    }
  });
};

const Count = Schema.Struct({ remaining: Schema.Int });

export const remainingRepairs = (sql: Sql) => {
  const [row] = sql.exec("SELECT count(*) AS remaining FROM standing_repair");

  return Schema.decodeUnknownSync(Count)(row).remaining;
};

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

const QueuedRow = Schema.Struct({
  did: Schema.String,
  floor: Schema.Int,
});

const ask = Effect.fn("Rehearsal.askMailbox")(function* askMailbox(
  cells: RepairCells,
  did: string,
  wanted: RepairRequest
) {
  const json = yield* Schema.encodeEffect(Request)(wanted);

  const reply = yield* mailboxCall(() =>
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

  yield* Effect.forEach(
    tickets,
    ({ floor, payload }) =>
      observed(payload.did).pipe(
        Effect.flatMap((issuer) =>
          ask(cells, payload.did, request(payload, floor, issuer))
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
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

    sql.exec("DELETE FROM standing_repair WHERE did=?", did);
  });
});

export const repairTick = Effect.fn("Rehearsal.repairTick")(
  function* repairTick(sql: Sql, cells: RepairCells) {
    if (remainingRepairs(sql) === 0) {
      return 0;
    }

    yield* align(sql, cells);
    yield* drainTickets(cells);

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
          Effect.catchCause(() =>
            Effect.sync(() => {
              sql.exec(
                "UPDATE standing_repair SET tries=tries+1 WHERE did=?",
                row.did
              );
            })
          )
        ),
      { concurrency: 8, discard: true }
    );

    return remainingRepairs(sql);
  }
);
