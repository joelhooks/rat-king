/* oxlint-disable typescript/promise-function-async -- Lazy Effect adapters and model commands. */
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import { expect } from "vitest";

import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import type { IssuerTransaction } from "../src/issuer-store.ts";
import { receiptAckMillis } from "../src/peer-lookup-evidence.ts";
import type {
  PeerLookupPermit,
  ReceiptDraft,
} from "../src/peer-lookup-evidence.ts";
import { testStoreFor } from "./helpers.ts";

const serviceDid = "did:web:evidence.example.invalid";

const issuerCommit = "fixture";

const expiresAt = 10_000;

const initialId = "correlation-for-model";

const freshProbe = "freshProbe";

const fixedFixture = "fixedFixture";

const kinds = [freshProbe, fixedFixture] as const;

const idAt = (index: number) => `correlation-cap-${index}`;

const draft = (
  permit: PeerLookupPermit,
  completedAt: number
): ReceiptDraft => ({
  bootstrapMemo: "memoInfinite",
  completedAt,
  correlationId: permit.correlationId,
  decision: "issuerNegative",
  did: `did:web:one-${permit.kind}.example.invalid`,
  dispatch: "none",
  kind: permit.kind,
  wake: "none",
});

const claims = (correlationId: string, kind: PeerLookupPermit["kind"]) => ({
  correlationId,
  kind,
  serviceDid,
});

const open = (
  tx: IssuerTransaction["peerLookup"],
  correlationId: string,
  now = 0
) => {
  const arm = {
    correlationId,
    expiresAt: now + expiresAt,
    issuerCommit,
    serviceDid,
  };

  expect(tx.arm(arm, now)).toBe(true);

  return arm;
};

const Command = Schema.Struct({
  action: Schema.Literals(["stage", "ack", "read", "close", "elapse"]),
  kind: Schema.Literals(kinds),
});

type CommandValue = typeof Command.Type;

interface Model {
  readonly rows: Map<PeerLookupPermit["kind"], { at: number; ack: boolean }>;
  closed: boolean;
  duplicate: boolean;
  now: number;
}

const command = ({ action, kind }: CommandValue) => ({
  check: () => true,
  run: (
    model: Model,
    real: (
      operation: (tx: IssuerTransaction["peerLookup"]) => void
    ) => Promise<void>
  ) => {
    const permit = { ...claims(initialId, kind), expiresAt, issuerCommit };
    const previous = model.rows.get(kind);

    const live = () =>
      !model.closed && !model.duplicate && model.now < expiresAt;

    return real((tx) => {
      switch (action) {
        case "elapse": {
          model.now += receiptAckMillis;
          break;
        }

        case "stage": {
          const accept = live() && previous === undefined;
          expect(tx.stage(permit, draft(permit, model.now), model.now)).toBe(
            accept
          );

          if (accept) {
            model.rows.set(kind, { ack: false, at: model.now });
          } else if (live()) {
            model.duplicate = true;
          }

          break;
        }

        case "ack": {
          if (previous !== undefined) {
            tx.confirm(permit, previous.at, model.now);

            if (live() && model.now - previous.at < receiptAckMillis) {
              previous.ack = true;
            }
          }

          break;
        }

        case "close": {
          model.closed = true;
          tx.read(initialId, true, model.now);
          break;
        }

        case "read": {
          break;
        }

        default: {
          const unreachable: never = action;
          throw new Error(String(unreachable));
        }
      }

      expect(
        tx.permit(claims(initialId, kind), issuerCommit, model.now)
      ).toEqual(live() ? permit : undefined);
      const observed = tx.read(initialId, false, model.now);
      const stored = [...model.rows.values()];

      const eligible =
        !model.duplicate &&
        stored.length === 2 &&
        stored.every(({ ack }) => ack);

      expect(observed?.state === "complete").toBe(eligible);
      expect(observed?.rows).toEqual(
        [...model.rows.entries()]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([rowKind, { at }]) => ({
            ...draft({ ...permit, kind: rowKind }, at),
            issuerCommit,
          }))
      );

      if (model.duplicate) {
        expect(observed?.reason).toBe("duplicateSlot");
      }
    });
  },
  toString: () => `${action} ${kind}`,
});

it.effect.prop(
  "immutable slots require timely acknowledgement and are fenced by close and expiry",
  {
    operations: Arbitrary.schema(
      Schema.Array(Command).check(Schema.isMaxLength(30))
    ),
  },
  ({ operations }) =>
    Effect.gen(function* modelLookupWindow() {
      const { sql } = yield* testStoreFor(serviceDid);
      const index = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));
      const context = yield* Effect.context();

      // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check commands need a Promise bridge to the real Effect transaction.
      const transact = Effect.runPromiseWith(context);

      yield* index.transaction(({ peerLookup }) => {
        open(peerLookup, initialId);
      });

      const model: Model = {
        closed: false,
        duplicate: false,
        now: 0,
        rows: new Map(),
      };

      const real = (operation: (tx: IssuerTransaction["peerLookup"]) => void) =>
        transact(
          index.transaction(({ peerLookup }) => {
            operation(peerLookup);
          })
        );

      yield* Effect.promise(() =>
        asyncModelRun(() => ({ model, real }), operations.map(command))
      );
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a full store never evicts, and only closed, read windows past retention make room",
  {
    closedIndex: Schema.Int.check(
      Schema.isBetween({ maximum: 127, minimum: 0 })
    ),
  },
  ({ closedIndex }) =>
    Effect.gen(function* fillLookupStore() {
      const { sql } = yield* testStoreFor(serviceDid);
      const index = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));
      const retention = 14 * 24 * 60 * 60 * 1000;

      const put = (correlationId: string, now: number) =>
        index.transaction(({ peerLookup: tx }) => {
          const arm = open(tx, correlationId, now);
          const permit: PeerLookupPermit = { ...arm, kind: freshProbe };

          return tx.stage(permit, draft(permit, now), now);
        });

      for (let slot = 0; slot < 128; slot += 1) {
        yield* index.transaction(({ peerLookup: tx }) => {
          const arm = open(tx, idAt(slot));

          for (const kind of kinds) {
            const permit = { ...arm, kind };
            expect(tx.stage(permit, draft(permit, 0), 0)).toBe(true);
            tx.confirm(permit, 0, 0);
          }
        });
      }

      const closed = idAt(closedIndex);
      const readOnly = idAt((closedIndex + 1) % 128);
      const unread = idAt((closedIndex + 2) % 128);
      yield* index.transaction(({ peerLookup: tx }) => {
        expect(tx.read(closed, true, 0)?.rows).toHaveLength(2);
        expect(tx.read(readOnly, false, 0)?.rows).toHaveLength(2);
      });

      const before = retention + expiresAt - 1;
      expect(yield* put("correlation-full-refused", before)).toBe(false);
      expect(
        yield* index.transaction(({ peerLookup: tx }) =>
          tx.read("correlation-full-refused", false, before)
        )
      ).toMatchObject({ reason: "capacity", rows: [], state: "invalid" });
      expect(yield* put("correlation-after-prune", before + 1)).toBe(true);

      yield* index.transaction(({ peerLookup: tx }) => {
        expect(tx.read(closed, false, before + 1)).toBeNull();
        expect(tx.read(readOnly, false, before + 1)?.rows).toHaveLength(2);
        expect(tx.read(unread, false, before + 1)?.rows).toHaveLength(2);
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);
