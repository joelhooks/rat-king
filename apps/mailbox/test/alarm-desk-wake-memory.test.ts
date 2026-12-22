import { it } from "@effect/vitest";
import { Console, Effect, Schema } from "effect";
import { expect } from "vitest";

import { EncryptedEnvelope } from "../../../packages/lexicon/src/defs.ts";
import {
  collectDeskWake,
  DeskWakeState,
  emptyDeskWake,
  SENT_MEMORY,
} from "../../../stacks/nest/alarm-desk-wake.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const now = 1_800_000_000_000;

const minute = 60_000;

const StateJson = Schema.fromJsonString(DeskWakeState);

const Cycle = Schema.Struct({
  accepted: Schema.Boolean,
  readable: Schema.Boolean,
  stuck: Schema.Literals(["acknowledge", "keep"]),
});

const envelope = Schema.decodeSync(EncryptedEnvelope)({
  aad: {
    messageId: "2222222222222",
    recipientDid: "did:web:recipient.invalid",
    recipientKeyId: "did:web:recipient.invalid#encryption",
    senderDid: "did:web:sender.invalid",
  },
  ciphertext: { $bytes: "AQ==" },
  enc: { $bytes: "AQ==" },
  suite: { aeadId: 0, kdfId: 0, kemId: 0 },
  version: 1,
});

it.effect.prop(
  "desk wakes stay bounded over a long run, and an id a desk still reports is never sent twice, even after its health was unreadable or its state predates per-desk memory",
  [
    Schema.Array(Cycle).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
    Schema.Int.check(
      Schema.isBetween({
        maximum: SENT_MEMORY * 2,
        minimum: SENT_MEMORY + 1,
      })
    ),
    Schema.Boolean,
  ],
  ([script, outage, olderState]) =>
    Effect.gen(function* longRun() {
      const delivered = new Set<string>();
      const oldest = { busy: 0, stuck: 0 };
      let state = emptyDeskWake;
      let cycles = 0;

      const idOf = (name: keyof typeof oldest) => `${name}-${oldest[name]}`;

      const cycle = Effect.fn("Test.deskWakeCycle")(function* cycle(
        step: typeof Cycle.Type
      ) {
        const at = now + cycles * minute;

        const sighting = (name: keyof typeof oldest) => ({
          health: {
            complete: true,
            lastAck: null,
            lease: null,
            oldestWake: null,
            oldestWakeSinceAck: { at, id: idOf(name), sender: "peer" },
            quietUnacked: 0,
          },
          name,
        });

        const next = yield* collectDeskWake(
          [{ name: "busy" }, { name: "stuck" }],
          [
            sighting("busy"),
            step.readable ? sighting("stuck") : { health: null, name: "stuck" },
          ],
          state,
          at,
          {
            prepare: (_waker, record) =>
              Effect.succeed({ envelope, recipient: record.messageId }),
            send: ({ recipient }) =>
              Effect.suspend(() => {
                expect(delivered.has(recipient)).toBe(false);

                if (!step.accepted) {
                  return Effect.fail(
                    new FleetError({ reason: "Send unavailable" })
                  );
                }

                delivered.add(recipient);

                return Effect.void;
              }),
          },
          () => Effect.void
        );

        expect(next.sent.length).toBeLessThanOrEqual(SENT_MEMORY + 2);

        if (step.accepted) {
          expect(delivered.has(idOf("busy"))).toBe(true);
          expect(delivered.has(idOf("stuck")) || !step.readable).toBe(true);
        }

        state = yield* Schema.encodeEffect(StateJson)(next).pipe(
          Effect.flatMap(Schema.decodeEffect(StateJson))
        );
        cycles += 1;
        oldest.busy += 1;

        if (step.stuck === "acknowledge") {
          oldest.stuck += 1;
        }
      });

      const steady = { accepted: true, readable: true, stuck: "keep" } as const;

      yield* cycle(steady);

      if (olderState) {
        state = { ...state, desks: {} };
        yield* cycle(steady);
      }

      yield* Effect.forEach(
        Array.from({ length: outage }, () => ({ ...steady, readable: false })),
        cycle,
        { discard: true }
      );
      yield* cycle(steady);
      yield* Effect.forEach(script, cycle, { discard: true });
      yield* cycle(steady);
    }).pipe(
      Effect.provideService(Console.Console, { ...console, log: () => {} })
    ),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);
