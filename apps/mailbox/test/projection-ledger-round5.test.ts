import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  beginCompensation,
  claimDueTickets,
  decodeProjection,
  directoryBootstrap,
  finishTicket,
  observeName,
  projectionTables,
  seededProjection,
  stateColumns,
  writeTicket,
} from "../src/issuer-name-state.ts";
import { NameCommand } from "../src/name-state.ts";
import type { NameStateValue, TicketValue } from "../src/name-state.ts";
import type { Sql } from "../src/sqlite.ts";
import { testStore } from "./helpers.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const did = (i: number) =>
  `did:web:entry${String(i).padStart(5, "0")}.example.invalid`;

const state = (
  i: number,
  version: number,
  leaseGeneration = 1
): NameStateValue => ({
  did: did(i),
  leaseExpiresAt: 5000,
  leaseGeneration,
  observedAt: 1000,
  retirement: null,
  version,
});

const ticket = (i: number, nonce = 0): TicketValue => ({
  command: NameCommand.cases.Clear.make({ name: `fixture/row-${i}` }),
  did: did(i),
  expectedVersion: i,
  opId: `fixture-${i}-${nonce}`,
});

const withLedger = <A>(run: (sql: Sql) => A) =>
  testStore.pipe(
    Effect.map(({ sql }) => {
      projectionTables(sql);

      return run(sql);
    })
  );

const read = (sql: Sql, i: number) => {
  const [row] = sql.exec(
    `SELECT ${stateColumns} FROM name_state WHERE did=?`,
    did(i)
  );

  return seededProjection(decodeProjection(row));
};

it.effect.prop(
  "once cut over to projected mode, a later bootstrap configuration cannot reenable bootstrap",
  [
    Schema.Array(Schema.Literals(["bootstrap", "degraded", "projected"])).check(
      Schema.isMaxLength(25)
    ),
  ],
  ([modes]) =>
    withLedger((sql) => {
      let cutOver = false;

      for (const mode of [...modes, "projected", "bootstrap"] as const) {
        expect(directoryBootstrap(sql, mode)).toBe(
          mode === "bootstrap" && !cutOver
        );
        cutOver ||= mode === "projected";
      }
    })
);

it.effect.prop(
  "older observations cannot replace a seeded newer projection",
  [n, n],
  ([i, version]) =>
    withLedger((sql) => {
      const latest = state(i, version + 1, 2);
      observeName(sql, latest);
      observeName(sql, state(i, version, 3));
      expect(read(sql, i)).toEqual(latest);
    })
);

it.effect.prop(
  "equal-version divergence invalidates the projection until a strictly newer observation arrives",
  [n, n],
  ([i, version]) =>
    withLedger((sql) => {
      const first = state(i, version);
      observeName(sql, first);
      observeName(sql, { ...first, leaseExpiresAt: first.leaseExpiresAt + 1 });
      expect(read(sql, i)).toBeUndefined();
      observeName(sql, first);
      expect(read(sql, i)).toBeUndefined();
      const next = { ...first, version: version + 1 };
      observeName(sql, next);
      expect(read(sql, i)).toEqual(next);
    })
);

it.effect.prop(
  "recording the same version with a new observation timestamp does not destroy standing evidence",
  [n, n],
  ([i, at]) =>
    withLedger((sql) => {
      const original = state(i, 9);
      observeName(sql, original);
      observeName(sql, { ...original, observedAt: original.observedAt + at });
      expect(read(sql, i)).toEqual(original);
    })
);

it.effect.prop(
  "only one unfinished ticket may own a DID, but finishing it releases that slot",
  [n, n],
  ([i, nonce]) =>
    withLedger((sql) => {
      const first = ticket(i);
      const second = ticket(i, nonce);
      expect(writeTicket(sql, first, 10)).toBe(true);
      expect(writeTicket(sql, second, 10)).toBe(false);
      expect(finishTicket(sql, second)).toBe(false);
      expect(finishTicket(sql, first)).toBe(true);
      expect(writeTicket(sql, second, 11)).toBe(true);
    })
);

it.effect.prop(
  "compensation uses compare-and-swap so a stale receipt cannot erase newer ticket state",
  [n, n],
  ([i, version]) =>
    withLedger((sql) => {
      const first = ticket(i);
      writeTicket(sql, first, 1000);

      const updated = beginCompensation(sql, first, {
        reason: "fixture",
        version,
      });

      expect(updated).toEqual({
        ...first,
        compensation: { reason: "fixture", version },
      });
      expect(
        beginCompensation(sql, first, { reason: "older", version: version + 1 })
      ).toBeUndefined();
      expect(finishTicket(sql, first)).toBe(false);
      expect(claimDueTickets(sql, 3000)).toEqual([updated]);
    })
);

it.effect.prop(
  "one drain claims sixteen equally due tickets in DID order and leaves the rest for the next drain",
  [n, Schema.Int.check(Schema.isBetween({ maximum: 23, minimum: 17 }))],
  ([i, size]) =>
    withLedger((sql) => {
      const tickets = Array.from({ length: size }, (_, index) =>
        ticket(i + index)
      );

      for (const row of tickets.toReversed()) {
        writeTicket(sql, row, 4000);
      }

      expect(claimDueTickets(sql, 6000)).toEqual(tickets.slice(0, 16));

      for (const row of tickets.slice(0, 16)) {
        finishTicket(sql, row);
      }

      expect(claimDueTickets(sql, 10_999)).toEqual([]);
      expect(claimDueTickets(sql, 11_000)).toEqual(tickets.slice(16));
    })
);

it.effect.prop(
  "retry debt grows from the claim time and reaches an exact minute cap",
  [n],
  ([initial]) =>
    withLedger((sql) => {
      const row = ticket(initial);
      writeTicket(sql, row, initial);
      let now = initial + 2000;

      for (const interval of [
        4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
      ]) {
        expect(claimDueTickets(sql, now)).toEqual([row]);

        const [stored] = sql.exec(
          "SELECT next_at FROM pending_ops WHERE did=?",
          row.did
        );

        expect(stored).toEqual({ next_at: now + interval });
        now += Math.max(interval, 5000);
      }
    })
);
