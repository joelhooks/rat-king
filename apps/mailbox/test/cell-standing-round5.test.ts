import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  applyNameTicket,
  cellNameTables,
  pendingNameState,
  standingState,
  writeNameState,
} from "../src/cell-name-state.ts";
import { NameCommand, TicketOutcome } from "../src/name-state.ts";
import { MailboxStore } from "../src/store.ts";
import { testStoreFor } from "./helpers.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const address = (i: number) => `did:web:fixture${i}.example.invalid`;

const setup = (i: number) =>
  Effect.gen(function* localCell() {
    const { layer, sql } = yield* testStoreFor(address(i));
    const store = yield* MailboxStore.pipe(Effect.provide(layer));
    cellNameTables(sql);

    const clear = {
      command: NameCommand.cases.Clear.make({ name: "fixture/row" }),
      did: address(i),
      expectedVersion: 0,
      opId: `clear-${i}`,
    };

    return { clear, sql, store };
  });

it.effect.prop(
  "an unobserved cell starts at revision zero with no fabricated lease or retirement",
  [n],
  ([i]) =>
    Effect.gen(function* freshCell() {
      const { sql, store } = yield* setup(i);
      expect(yield* store.transaction((tx) => standingState(sql, tx))).toEqual({
        did: address(i),
        leaseExpiresAt: 0,
        leaseGeneration: 0,
        observedAt: 0,
        retirement: null,
        version: 0,
      });
      expect(pendingNameState(sql)).toBeUndefined();
    })
);

it.effect.prop(
  "writes capture lease and retirement evidence at the same revision",
  [n, n],
  ([i, now]) =>
    Effect.gen(function* observedCell() {
      const { sql, store } = yield* setup(i);

      const retirement = {
        by: address(i),
        name: `fixture/row-${i}`,
        retiredAt: now,
      };

      const observed = yield* store.transaction((tx) => {
        tx.setLease({
          expiresAt: now + 1000,
          generation: i,
          leaseId: `lease-${i}`,
        });
        tx.setRetirement(retirement);

        return writeNameState(sql, tx, now);
      });

      expect(observed).toEqual({
        did: address(i),
        leaseExpiresAt: now + 1000,
        leaseGeneration: i,
        observedAt: now,
        retirement,
        version: 1,
      });
      expect(pendingNameState(sql)).toEqual(observed);
    })
);

it.effect.prop(
  "replaying a successful ticket at its resulting revision returns the original receipt without staging",
  [n],
  ([i]) =>
    Effect.gen(function* replayTicket() {
      const { clear, sql, store } = yield* setup(i);

      const earlier = yield* store.transaction((tx) =>
        applyNameTicket(sql, tx, clear, [], 100, () =>
          writeNameState(sql, tx, 100)
        )
      );

      expect(earlier.outcome).toEqual(
        TicketOutcome.cases.Applied.make({ cleared: false })
      );

      const replay = yield* store.transaction((tx) =>
        applyNameTicket(sql, tx, clear, [], 120, () => {
          throw new Error("must not stage replay");
        })
      );

      expect(replay).toEqual(earlier);
    })
);

it.effect.prop(
  "a later unrelated revision overtakes a cached applied reply",
  [n, n],
  ([i, gap]) =>
    Effect.gen(function* staleReceipt() {
      const { clear, sql, store } = yield* setup(i);
      yield* store.transaction((tx) =>
        applyNameTicket(sql, tx, clear, [], 100, () =>
          writeNameState(sql, tx, 100)
        )
      );

      const state = yield* store.transaction((tx) =>
        writeNameState(sql, tx, 100 + gap)
      );

      const replay = yield* store.transaction((tx) =>
        applyNameTicket(sql, tx, clear, [], 120 + gap, () => {
          throw new Error("must not stage stale replay");
        })
      );

      expect(replay).toEqual({
        outcome: TicketOutcome.cases.Superseded.make({}),
        state,
      });
    })
);

it.effect.prop(
  "clearing a retirement distinguishes an actual removal from a no-op",
  [n, Schema.Boolean],
  ([i, present]) =>
    Effect.gen(function* clearRetirement() {
      const { clear, sql, store } = yield* setup(i);

      const reply = yield* store.transaction((tx) => {
        if (present) {
          tx.setRetirement({
            by: address(i),
            name: clear.command.name,
            retiredAt: i,
          });
        }

        return applyNameTicket(sql, tx, clear, [], 2000, () =>
          writeNameState(sql, tx, 2000)
        );
      });

      expect(reply.outcome).toEqual(
        TicketOutcome.cases.Applied.make({ cleared: present })
      );
      expect(reply.state.retirement).toBeNull();
    })
);

it.effect.prop(
  "repointing an active name produces a typed refusal at the unchanged revision",
  [n],
  ([i]) =>
    Effect.gen(function* refusedRepoint() {
      const { clear, sql, store } = yield* setup(i);

      const repoint = {
        ...clear,
        command: NameCommand.cases.Repoint.make({
          successor: `fixture/new-${i}`,
          updatedAt: i,
        }),
      };

      const result = yield* store.transaction((tx) =>
        applyNameTicket(sql, tx, repoint, [], i, () => {
          throw new Error("refusal cannot stage a write");
        })
      );

      expect(result.outcome).toMatchObject({ error: "NotRetired" });
      expect(result.state.version).toBe(0);
      expect(pendingNameState(sql)).toBeUndefined();
    })
);
