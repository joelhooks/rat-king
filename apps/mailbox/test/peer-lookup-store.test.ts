/* oxlint-disable typescript/promise-function-async -- Model adapters return Effect runtime promises. */
import { it } from "@effect/vitest";
import { Arbitrary, Effect, flow, Option, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import { expect } from "vitest";

import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import { receiptAckMillis } from "../src/peer-lookup-evidence.ts";
import type {
  PeerLookupPermit,
  ReceiptDraft,
} from "../src/peer-lookup-evidence.ts";
import { omitted } from "../src/replica.ts";
import type { Sql } from "../src/sqlite.ts";
import { testStoreFor } from "./helpers.ts";

const serviceDid = "did:web:evidence.example.invalid";

const issuerCommit = "fixture";

const lifetime = 25_000;

const retention = 14 * 24 * 60 * 60 * 1000;

const initialId = "correlation-for-model";

const kinds = ["freshProbe", "fixedFixture"] as const;

type Kind = (typeof kinds)[number];

const armDraft = (correlationId: string, now = 0) => ({
  correlationId,
  expiresAt: now + lifetime,
  issuerCommit,
  serviceDid,
});

const claim = (correlationId: string, kind: Kind) => ({
  correlationId,
  kind,
  serviceDid,
});

const draft = (permit: PeerLookupPermit): ReceiptDraft => ({
  bootstrapMemo: "memoInfinite",
  completedAt: -1_000_000,
  correlationId: permit.correlationId,
  decision: "issuerNegative",
  did: `did:web:${permit.kind}.example.invalid`,
  dispatch: "none",
  kind: permit.kind,
  wake: "none",
});

const Step = Schema.Literals([
  "reserve",
  "stage",
  "confirm",
  "seal",
  "read",
  "close",
  "elapse",
]);

const Command = Schema.Struct({ kind: Schema.Literals(kinds), step: Step });

type CommandValue = typeof Command.Type;

interface ModelSlot {
  at: number;
  state: "reserved" | "staged" | "confirmed" | "sealed";
}

interface Model {
  readonly slots: Map<Kind, ModelSlot>;
  closed: boolean;
  fault: "duplicateSlot" | "writeUnacknowledged" | null;
  now: number;
}

const transitions = {
  confirm: { from: "staged", to: "confirmed" },
  seal: { from: "confirmed", to: "sealed" },
  stage: { from: "reserved", to: "staged" },
} as const;

const expiredReservation = (model: Model) =>
  [...model.slots.values()].some(
    ({ at, state }) => state !== "sealed" && model.now - at >= receiptAckMillis
  );

const reserveModel = (model: Model, kind: Kind) => {
  if (model.slots.has(kind)) {
    model.fault = "duplicateSlot";
  } else {
    model.slots.set(kind, { at: model.now, state: "reserved" });
  }
};

const progressModel = (
  model: Model,
  action: CommandValue,
  step: keyof typeof transitions,
  previous: ReturnType<Model["slots"]["get"]>
) => {
  const transition = transitions[step];

  if (previous?.state === transition.from) {
    previous.state = transition.to;
  } else if (action.step === "stage" && previous !== undefined) {
    model.fault = "duplicateSlot";
  }
};

const stepModel = (model: Model, action: CommandValue) => {
  const previous = model.slots.get(action.kind);
  const live = !model.closed && !model.fault && model.now < lifetime;

  const complete =
    [...model.slots.values()].filter(({ state }) => state === "sealed")
      .length === 2;

  switch (action.step) {
    case "reserve": {
      if (live && !complete) {
        reserveModel(model, action.kind);
      }

      break;
    }

    case "stage":
    case "confirm":
    case "seal": {
      if (live && !complete) {
        progressModel(model, action, action.step, previous);
      }

      break;
    }

    case "elapse": {
      model.now += receiptAckMillis;

      if (model.fault === null && expiredReservation(model)) {
        model.fault = "writeUnacknowledged";
      }

      break;
    }

    case "close": {
      model.closed = true;
      break;
    }

    case "read": {
      break;
    }

    default: {
      const unreachable: never = action.step;
      throw new Error(String(unreachable));
    }
  }
};

const modelEvidence = (model: Model) => {
  const settled = [...model.slots].filter(
    ([, slot]) => slot.state === "sealed"
  ).length;

  const state = () => {
    if (model.fault === "duplicateSlot") {
      return "invalid";
    }

    if (model.fault === "writeUnacknowledged") {
      return "inconclusive";
    }

    if (settled === 2) {
      return "complete";
    }

    return model.closed || model.now >= lifetime ? "inconclusive" : "pending";
  };

  return { reason: model.fault, state: state() };
};

const realSteps = (store: typeof IssuerStore.Service) => {
  const read = (now: number) =>
    store.transaction(({ peerLookup }) =>
      peerLookup.read(initialId, false, now)
    );

  const move = (
    action: CommandValue,
    permits: Map<Kind, PeerLookupPermit>,
    now: number
  ) => {
    if (action.step === "reserve") {
      return store
        .reserveLookup(
          claim(initialId, action.kind),
          issuerCommit,
          issuerCommit,
          now
        )
        .pipe(
          Effect.tap((permit) =>
            Effect.sync(() => {
              if (permit !== null) {
                permits.set(action.kind, permit);
              }
            })
          ),
          Effect.asVoid
        );
    }

    return store.transaction(({ peerLookup }) => {
      if (action.step === "close") {
        peerLookup.read(initialId, true, now);
      }

      const permit = permits.get(action.kind) ?? {
        ...claim(initialId, action.kind),
        expiresAt: lifetime,
        issuerCommit,
        reservationId: 0,
        reservedAt: 0,
      };

      if (action.step === "stage") {
        peerLookup.stage(permit, draft(permit), now);
      } else if (action.step === "confirm") {
        peerLookup.confirm(permit, now);
      } else if (action.step === "seal") {
        peerLookup.seal(permit, now);
      }
    });
  };

  return { move, read };
};

interface Real {
  readonly play: (model: Model, action: CommandValue) => Promise<void>;
}

const command = (action: CommandValue) => ({
  check: () => true,
  run: (model: Model, real: Real) => real.play(model, action),
  toString: () => `${action.step} ${action.kind}`,
});

it.effect.prop(
  "reserved slots cannot be replaced and only two timely seals complete a window, regardless of worker clock",
  {
    operations: Arbitrary.schema(
      Schema.Array(Command).check(Schema.isMaxLength(40))
    ),
  },
  ({ operations }) =>
    Effect.gen(function* modelLookupWindow() {
      const { sql } = yield* testStoreFor(serviceDid);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));
      const context = yield* Effect.context();
      // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check commands use a Promise bridge.
      const run = Effect.runPromiseWith(context);
      const ports = realSteps(store);
      const permits = new Map<Kind, PeerLookupPermit>();

      const model: Model = {
        closed: false,
        fault: null,
        now: 0,
        slots: new Map(),
      };

      expect(
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.arm(armDraft(initialId), 0)
        )
      ).toBe("installed");

      const real: Real = {
        play: (current, action) =>
          run(
            Effect.gen(function* play() {
              yield* ports.move(action, permits, current.now);
              stepModel(current, action);

              const observed = yield* ports.read(current.now);

              expect(observed).toMatchObject(modelEvidence(current));
            })
          ),
      };

      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({ model, real }),
          [
            command({ kind: "freshProbe", step: "stage" }),
            ...operations.map(command),
          ]
        )
      );
    }).pipe(Effect.scoped)
);

const idAt = (index: number) => `correlation-cap-${index}`;

it.effect.prop(
  "expired windows release the two caps without evicting unread rows early",
  {
    retained: Schema.Int.check(Schema.isBetween({ maximum: 127, minimum: 0 })),
  },
  ({ retained }) =>
    Effect.gen(function* capLookupWindows() {
      const { sql } = yield* testStoreFor(serviceDid);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));

      const arm = (id: string, now: number) =>
        store.transaction(({ peerLookup }) =>
          peerLookup.arm(armDraft(id, now), now)
        );

      const write = (id: string, kind: Kind, now: number) =>
        Effect.gen(function* writeSlot() {
          const permit = yield* store.reserveLookup(
            claim(id, kind),
            issuerCommit,
            issuerCommit,
            now
          );

          if (permit === null) {
            return false;
          }

          return yield* store.transaction(({ peerLookup }) => {
            if (!peerLookup.stage(permit, draft(permit), now)) {
              return false;
            }

            expect(peerLookup.confirm(permit, now)).toBe(true);
            peerLookup.seal(permit, now);

            return true;
          });
        });

      for (let index = 0; index < 256; index += 1) {
        const id = idAt(index);

        expect(yield* arm(id, 0)).toBe("installed");
      }

      for (let index = 0; index < 128; index += 1) {
        for (const kind of kinds) {
          expect(yield* write(idAt(index), kind, 0)).toBe(true);
        }
      }

      expect(yield* arm("correlation-window-cap", 0)).toBe("capacity");
      const retainedId = idAt(retained);
      const discardId = idAt((retained + 2) % 128);

      expect(
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.discard(discardId, false)
        )
      ).toBe("unread");
      expect(
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.discard(discardId, true)
        )
      ).toBe("discarded");
      expect(yield* arm(discardId, 0)).toBe("installed");

      for (const kind of kinds) {
        expect(yield* write(discardId, kind, 0)).toBe(true);
      }

      const openedAt = lifetime + retention - 1;
      expect(yield* arm("correlation-stage-cap", openedAt)).toBe(
        "receiptCapacity"
      );

      const retainedBefore = yield* store.transaction(({ peerLookup }) =>
        peerLookup.read(retainedId, false, openedAt)
      );

      expect(retainedBefore?.rows).toHaveLength(2);

      expect(yield* arm("correlation-after-expiry", openedAt + 1)).toBe(
        "installed"
      );
      expect(
        yield* write("correlation-after-expiry", "freshProbe", openedAt + 1)
      ).toBe(true);

      const previous = yield* store.transaction(({ peerLookup }) =>
        peerLookup.read(idAt((retained + 1) % 128), false, openedAt + 1)
      );

      expect(previous).toBeNull();
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 100 }, timeout: 60_000 }
);

it.effect(
  "a closed and read window prunes at the close cutoff before the conflict check",
  () =>
    Effect.gen(function* closedRetention() {
      const { sql } = yield* testStoreFor(serviceDid);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));

      const arm = (now: number) =>
        store.transaction(({ peerLookup }) =>
          peerLookup.arm(armDraft(initialId, now), now)
        );

      expect(yield* arm(0)).toBe("installed");

      const permit = yield* store.reserveLookup(
        claim(initialId, "freshProbe"),
        issuerCommit,
        issuerCommit,
        0
      );

      if (permit === null) {
        return yield* Effect.die("Expected a live reservation");
      }

      const closed = yield* store.transaction(({ peerLookup }) => {
        expect(peerLookup.stage(permit, draft(permit), 0)).toBe(true);
        expect(peerLookup.confirm(permit, 0)).toBe(true);
        peerLookup.seal(permit, 0);

        return peerLookup.read(initialId, true, 1);
      });

      expect(closed?.rows).toHaveLength(1);
      expect(yield* arm(retention)).toBe("conflict");
      expect(yield* arm(retention + 1)).toBe("installed");
      expect(
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.read(initialId, false, retention + 1)
        )
      ).toMatchObject({ outstanding: [], rows: [], state: "pending" });

      return yield* Effect.void;
    }).pipe(Effect.scoped)
);

it.effect(
  "a discarded permit cannot stage or invalidate its replacement in the same Issuer tick",
  () =>
    Effect.gen(function* staleDiscardPermit() {
      const { sql } = yield* testStoreFor(serviceDid);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));

      const reserve = () =>
        store.reserveLookup(
          claim(initialId, "freshProbe"),
          issuerCommit,
          issuerCommit,
          0
        );

      const arm = () =>
        store.transaction(({ peerLookup }) =>
          peerLookup.arm(armDraft(initialId), 0)
        );

      expect(yield* arm()).toBe("installed");

      const stale = yield* reserve();

      if (stale === null) {
        return yield* Effect.die("Expected a live stale reservation");
      }

      expect(
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.discard(initialId, true)
        )
      ).toBe("discarded");
      expect(yield* arm()).toBe("installed");
      expect(yield* reserve()).not.toBeNull();

      const window = yield* store.transaction(({ peerLookup }) => {
        expect(peerLookup.stage(stale, draft(stale), 0)).toBe(false);
        peerLookup.invalidate(stale, "writeUnacknowledged", null);

        return peerLookup.read(initialId, false, 0);
      });

      expect(window).toMatchObject({
        outstanding: ["freshProbe"],
        rows: [],
        state: "pending",
      });

      return yield* Effect.void;
    }).pipe(Effect.scoped)
);

it.effect(
  "an empty faulted window retains its diagnostic until expiry plus retention",
  () =>
    Effect.gen(function* retainedFault() {
      const { sql } = yield* testStoreFor(serviceDid);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));

      const withReceipts = <A>(
        run: Parameters<typeof store.transaction<A>>[0]
      ) => store.transaction(run);

      expect(
        yield* withReceipts(({ peerLookup }) =>
          peerLookup.arm(armDraft(initialId), 0)
        )
      ).toBe("installed");

      const permit = yield* store.reserveLookup(
        claim(initialId, "freshProbe"),
        issuerCommit,
        issuerCommit,
        0
      );

      if (permit === null) {
        return yield* Effect.die("Expected a live permit");
      }

      yield* withReceipts(({ peerLookup }) => {
        peerLookup.invalidate(permit, "unobservedBranch", null);
      });
      yield* withReceipts(({ peerLookup }) =>
        peerLookup.read(initialId, true, 1)
      );

      const advance = (now: number) =>
        withReceipts(({ peerLookup }) => {
          expect(
            peerLookup.arm(armDraft(`trigger-prune-${now}`, now), now)
          ).toBe("installed");

          return peerLookup.read(initialId, false, now);
        });

      expect(yield* advance(retention + 1)).toMatchObject({
        reason: "unobservedBranch",
        rows: [],
        state: "inconclusive",
      });
      expect(yield* advance(lifetime + retention - 1)).toMatchObject({
        reason: "unobservedBranch",
        rows: [],
        state: "inconclusive",
      });
      expect(yield* advance(lifetime + retention)).toBeNull();

      return yield* Effect.void;
    }).pipe(Effect.scoped)
);

it.effect(
  "unknown correlations read by primary key with no extra Issuer transaction",
  () =>
    Effect.gen(function* unknownPermit() {
      const { sql } = yield* testStoreFor(serviceDid);
      let txCount = 0;
      const reads: string[] = [];

      const watched: Sql = {
        exec: (query, ...args) => {
          reads.push(query);

          return sql.exec(query, ...args);
        },
        transaction: (run) => {
          txCount += 1;

          return sql.transaction(run);
        },
      };

      const store = yield* IssuerStore.pipe(
        Effect.provide(issuerStore(watched))
      );

      const before = txCount;
      reads.length = 0;

      const unknown = claim(initialId, "freshProbe");

      expect(yield* store.activeLookup(unknown, issuerCommit, 0)).toBe(false);
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain(
        "FROM peer_lookup_windows WHERE correlation_id=?"
      );
      expect(txCount).toBe(before);

      expect(
        yield* store.reserveLookup(unknown, issuerCommit, issuerCommit, 0)
      ).toBeNull();
      expect(txCount).toBe(before);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a reservation made before a promotion changes nothing in the promoted issuer, even after the same window is armed and reserved again",
  {
    armed: Schema.Boolean,
    kind: Schema.Literals(kinds),
    later: Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 })),
    staged: Schema.Boolean,
  },
  ({ armed, kind, later, staged }) =>
    Effect.gen(function* reservedBefore() {
      const before = yield* testStoreFor(serviceDid);
      const after = yield* testStoreFor(serviceDid);

      const old = yield* IssuerStore.pipe(
        Effect.provide(issuerStore(before.sql))
      );

      const promoted = yield* IssuerStore.pipe(
        Effect.provide(issuerStore(after.sql))
      );

      const reserve = Effect.fn("Test.reserve")(function* reserve(
        store: typeof IssuerStore.Service,
        now: number
      ) {
        yield* store.transaction(({ peerLookup }) =>
          peerLookup.arm(armDraft(initialId, now), now)
        );

        return yield* store
          .reserveLookup(
            claim(initialId, kind),
            issuerCommit,
            issuerCommit,
            now
          )
          .pipe(
            Effect.flatMap(flow(Option.fromNullishOr, Effect.fromOption)),
            Effect.orDie
          );
      });

      const permit = yield* reserve(old, 0);

      if (armed) {
        const next = yield* reserve(promoted, later);
        expect(next.reservationId).toBe(permit.reservationId);

        if (staged) {
          yield* promoted.transaction(({ peerLookup }) =>
            peerLookup.stage(next, draft(next), later)
          );
        }
      }

      const held = () =>
        omitted.ISSUER.map((table) => [
          ...after.sql.exec(`SELECT * FROM ${table}`),
        ]);

      const untouched = held();

      yield* promoted.transaction(({ peerLookup }) => {
        peerLookup.stage(permit, draft(permit), later);
        peerLookup.confirm(permit, later);
        peerLookup.seal(permit, later);
      });

      expect(held()).toEqual(untouched);
    }).pipe(Effect.scoped)
);
