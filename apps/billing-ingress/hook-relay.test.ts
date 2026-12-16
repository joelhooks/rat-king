// @effect-diagnostics asyncFunction:off -- fast-check models execute Effect at the test boundary.
/* oxlint-disable typescript/promise-function-async -- asyncModelRun is a Promise-based test adapter. */
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import { RelayFailure } from "../../stacks/nest/billing-failure.ts";
import {
  HookRelay,
  JOURNAL_VERSION,
  reconcileCopies,
  relayHookAlert,
  reloadEntry,
  StoredJournalJson,
} from "../../stacks/nest/hook-relay.ts";
import type {
  HookJournalEntryValue,
  WakeIntent,
} from "../../stacks/nest/hook-relay.ts";
import type { Sealed } from "../../stacks/nest/seal.ts";

const Outcome = Schema.Literals(["success", "refused", "uncertain", "lost"]);

const Pass = Schema.Struct({
  crash: Schema.Literals(["none", "save", "ack", "notice"]),
  sends: Schema.Tuple([Outcome, Outcome, Outcome]),
});

const Input = Schema.Struct({
  copies: Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: 0 })),
  passes: Schema.Array(Pass).check(
    Schema.isMinLength(3),
    Schema.isMaxLength(25)
  ),
  payload: Schema.Json,
  receivedAt: Schema.Finite,
  wake: Schema.Boolean,
});

const exitCode = { lost: 3, refused: 2, success: 0, uncertain: 3 } as const;

const names = ["primary-desk", "copy-a", "copy-b"];

const sealedFor = (index: number): typeof Sealed.Type => {
  const messageId = `222222222222${index + 2}`;

  return {
    envelope: {
      aad: {
        messageId,
        recipientDid: `did:web:${names[index] ?? "x"}.example.invalid`,
        recipientKeyId: `did:web:${names[index] ?? "x"}.example.invalid#encryption`,
        senderDid: "did:web:hook-alerts.example.invalid",
      },
      ciphertext: { $bytes: "AQ==" },
      enc: { $bytes: "AQ==" },
      suite: { aeadId: 1, kdfId: 1, kemId: 16 },
      version: 1,
    },
    messageId,
    to: names[index] ?? "x",
  };
};

it.effect.prop(
  "models sends, copies and crash windows: one seal, copies after the primary, wake intent kept, a refused primary is recorded terminal, never resent, noticed, then acked",
  { input: Arbitrary.schema(Input) },
  ({ input }) =>
    Effect.gen(function* modelTest() {
      const alert = {
        id: "a".repeat(64),
        payload: input.payload,
        receivedAt: input.receivedAt,
      };

      const deliveries = Array.from({ length: input.copies + 1 }, (_, index) =>
        sealedFor(index)
      );

      let journal: HookJournalEntryValue | undefined;
      const noticeDays = new Set<string>();
      let notices = 0;
      let seals = 0;
      let acks = 0;
      const admitted = new Set<string>();
      const outer = yield* Effect.context();

      const expectedIntent = (to: string): WakeIntent => {
        if (to !== "primary-desk") {
          return { wakeReason: "cc", woke: false };
        }

        return input.wake
          ? { wakeReason: "to", woke: true }
          : { wakeReason: "quiet", woke: false };
      };

      interface Model {
        acked: boolean;
        refused: boolean;
      }

      const commands: AsyncCommand<Model, object>[] = input.passes.map(
        (pass) => ({
          check: (model) => !model.acked,
          run: async (model) => {
            const outcomes = [...pass.sends];
            let saveCrashed = false;
            let primaryRefused = false;
            let noticed = false;
            const beforeAcks = acks;

            const relay = HookRelay.of({
              ack: () => {
                const primary = journal?.deliveries[0];

                if (primary?.state === "refused") {
                  expect(primary.code).toBe(exitCode.refused);
                  expect(noticed).toBe(true);
                } else {
                  expect(primary?.state).toBe("sent");
                }

                expect(
                  journal?.deliveries.every(({ state }) => state !== "pending")
                ).toBe(true);

                if (pass.crash === "ack") {
                  return Effect.fail(
                    new RelayFailure({ operation: "simulated-ack-crash" })
                  );
                }

                acks += 1;

                return Effect.void;
              },
              load: () => Effect.succeed(journal),
              notice: (id, code) => {
                expect(id).toBe(alert.id);
                expect(code).toBe(exitCode.refused);
                expect(journal?.deliveries[0]?.state).toBe("refused");

                if (pass.crash === "notice") {
                  return Effect.fail(
                    new RelayFailure({ operation: "simulated-notice-crash" })
                  );
                }

                if (!noticeDays.has("today")) {
                  noticeDays.add("today");
                  notices += 1;
                }

                noticed = true;

                return Effect.void;
              },
              refused: (_id, to) => {
                const settled = journal?.deliveries.find(
                  (delivery) => delivery.sealed.to === to
                );

                expect(["refused", "dropped"]).toContain(settled?.state);

                return Effect.void;
              },
              save: (entry) => {
                const progressed = entry.deliveries.some(
                  ({ state }) => state !== "pending"
                );

                if (progressed && pass.crash === "save" && !saveCrashed) {
                  saveCrashed = true;

                  return Effect.fail(
                    new RelayFailure({ operation: "simulated-save-crash" })
                  );
                }

                journal = entry;

                return Effect.void;
              },
              seal: () => {
                seals += 1;

                return Effect.succeed({
                  deliveries: deliveries.map((sealed, index) => ({
                    role: index === 0 ? ("to" as const) : ("cc" as const),
                    sealed,
                  })),
                  wake: input.wake,
                });
              },
              send: (sealed, intent) => {
                expect(deliveries).toContainEqual(sealed);
                expect(intent).toEqual(expectedIntent(sealed.to));

                if (sealed.to === "primary-desk") {
                  expect(journal?.deliveries[0]?.state).toBe("pending");
                } else {
                  expect(journal?.deliveries[0]?.state).toBe("sent");
                }

                const outcome = outcomes.shift() ?? "success";

                if (sealed.to === "primary-desk" && outcome === "refused") {
                  primaryRefused = true;
                }

                if (outcome === "success" || outcome === "lost") {
                  admitted.add(sealed.messageId);
                }

                return Effect.succeed(exitCode[outcome]);
              },
            });

            // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- asyncModelRun requires a Promise command.
            const result = await Effect.runPromiseWith(outer)(
              relayHookAlert(alert).pipe(
                Effect.provideService(HookRelay, relay),
                Effect.result
              )
            );

            expect(seals).toBe(1);
            expect(journal?.wake).toBe(input.wake);
            expect(admitted.size).toBeLessThanOrEqual(deliveries.length);

            if (acks > beforeAcks) {
              model.acked = true;
              expect(Result.getOrUndefined(result)).toBe(
                journal?.deliveries[0]?.state === "refused"
                  ? "refused"
                  : "acked"
              );
            }

            if (primaryRefused && !saveCrashed) {
              expect(journal?.deliveries[0]?.state).toBe("refused");
            }

            if (journal?.deliveries[0]?.state === "refused") {
              model.refused = true;
            }

            expect(notices).toBe(model.refused && noticeDays.size > 0 ? 1 : 0);

            if (
              pass.crash === "none" &&
              pass.sends
                .slice(0, deliveries.length)
                .every((s) => s === "success" || s === "refused")
            ) {
              expect(model.acked).toBe(true);
            }
          },
          toString: () => JSON.stringify(pass),
        })
      );

      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({ model: { acked: false, refused: false }, real: {} }),
          commands
        )
      );
    })
);

const Delivery = Schema.Struct({
  role: Schema.Literals(["to", "cc"]),
  state: Schema.Literals(["pending", "sent", "refused", "dropped"]),
  to: Schema.Literals(["copy-a", "copy-b", "copy-c"]),
});

it.prop(
  "on reload, pending copies to names no longer in the stage cc are dropped and nothing else changes",
  {
    copies: Arbitrary.schema(
      Schema.Array(Delivery).check(Schema.isMaxLength(3))
    ),
    current: Arbitrary.schema(
      Schema.Array(Schema.Literals(["copy-a", "copy-b", "copy-c"]))
    ),
  },
  ({ copies, current }) => {
    const entry: HookJournalEntryValue = {
      alert: { id: "c".repeat(64), payload: null, receivedAt: 0 },
      deliveries: [
        { role: "to", sealed: sealedFor(0), state: "sent" },
        ...copies.map(({ state, to }, index) => ({
          role: "cc" as const,
          sealed: { ...sealedFor(index + 1), to },
          state,
        })),
      ],
      version: JOURNAL_VERSION,
      wake: false,
    };

    const reconciled = reconcileCopies(entry, current);

    expect(reconciled.deliveries[0]).toEqual(entry.deliveries[0]);

    for (const [index, before] of entry.deliveries.entries()) {
      const after = reconciled.deliveries[index];

      const stale =
        before.role === "cc" &&
        before.state === "pending" &&
        !current.some((name) => name === before.sealed.to);

      expect(after?.state).toBe(stale ? "dropped" : before.state);
      expect(after?.sealed).toEqual(before.sealed);
    }
  }
);

const State = Schema.Literals(["pending", "sent", "refused", "dropped"]);

it.prop(
  "reloading stored journal JSON never reseals or resends a settled primary: a legacy entry is resealed only while its primary is pending, and its unsent copies are dropped",
  {
    copies: Arbitrary.schema(Schema.Array(State).check(Schema.isMaxLength(2))),
    primary: Arbitrary.schema(Schema.Literals(["pending", "sent", "refused"])),
    versioned: Arbitrary.schema(Schema.Boolean),
  },
  ({ copies, primary, versioned }) => {
    const deliveries = [primary, ...copies].map((state, index) => {
      const delivery = {
        role: index === 0 ? ("to" as const) : ("cc" as const),
        sealed: sealedFor(index),
        state,
      };

      return state === "refused"
        ? { ...delivery, code: exitCode.refused }
        : delivery;
    });

    const raw = {
      alert: { id: "d".repeat(64), payload: null, receivedAt: 0 },
      deliveries,
      wake: false,
    };

    const text = JSON.stringify(
      versioned ? { ...raw, version: JOURNAL_VERSION } : raw
    );

    const loaded = reloadEntry(
      Schema.decodeUnknownSync(StoredJournalJson)(text)
    );

    if (!versioned && primary === "pending") {
      expect(loaded).toBeUndefined();

      return;
    }

    expect(loaded?.version).toBe(JOURNAL_VERSION);
    expect(loaded?.deliveries[0]).toEqual(deliveries[0]);

    expect(loaded?.deliveries.slice(1)).toEqual(
      deliveries
        .slice(1)
        .map((delivery) =>
          !versioned && delivery.state === "pending"
            ? { ...delivery, state: "dropped" }
            : delivery
        )
    );
  }
);
