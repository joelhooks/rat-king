// @effect-diagnostics asyncFunction:off -- fast-check models execute Effect at the test boundary.
/* oxlint-disable typescript/promise-function-async -- asyncModelRun is a Promise-based test adapter. */
import { it } from "@effect/vitest";
import * as Push from "@rat-king/lexicon/device.pendingPush";
import { Arbitrary, Console, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import type { PushOutcome } from "../../../stacks/nest/alarm-apns.ts";
import { PushAttempts } from "../../../stacks/nest/alarm-push-state.ts";
import type { PushAttemptsValue } from "../../../stacks/nest/alarm-push-state.ts";
import {
  BAD_TOKEN_LIMIT,
  dispatchPush,
  loadAlarmPush,
} from "../../../stacks/nest/alarm-push.ts";
import { CliError } from "../cli/identity.ts";
import { SecretStore } from "../cli/secrets.ts";

it.effect.prop(
  "the persisted attempt suppresses replays across restarts, and newer mail until the minute ends",
  {
    elapsed: Schema.Int.check(
      Schema.isBetween({ maximum: 120_000, minimum: 0 })
    ),
  },
  ({ elapsed }) =>
    Effect.gen(function* verify() {
      const sent: number[] = [];
      let state: PushAttemptsValue = {};

      const poll = (notice: Push.NoticeValue) =>
        dispatchPush(
          state,
          [{ name: "phone-fixture", notice }],
          (value) =>
            Effect.sync(() => {
              expect(state["phone-fixture"]?.messageId).toBe(value.messageId);
              sent.push(value.admissionSeq);

              return { sent: true as const };
            }),
          (next) =>
            Effect.sync(() => {
              state = next;
            })
        );

      const first = yield* Schema.decodeUnknownEffect(Push.Notice)({
        admissionSeq: 1,
        body: "New sealed message",
        environment: "sandbox",
        messageId: "2222222222222",
        title: "Rat King",
        token: "12",
      });

      const next = yield* Schema.decodeUnknownEffect(Push.Notice)({
        ...first,
        admissionSeq: 2,
        messageId: "2222222222223",
      });

      yield* poll(first);
      yield* TestClock.adjust(elapsed);
      yield* poll(first);
      yield* poll(next);

      expect(sent).toEqual(elapsed < 60_000 ? [1] : [1, 2]);
    })
);

it.effect.prop(
  "a missing APNs ref emits one generic health fact and leaves the sender off",
  [Schema.NonEmptyString],
  ([secret]) =>
    Effect.gen(function* unconfigured() {
      const messages: unknown[][] = [];

      const sender = yield* loadAlarmPush({
        names: ["phone-fixture"],
        secret,
      }).pipe(
        Effect.provideService(SecretStore, {
          add: () => Effect.void,
          exists: () => Effect.succeed(false),
          lease: () =>
            Effect.fail(
              new CliError({ reason: "Secret-store command refused" })
            ),
        }),
        Effect.provideService(Console.Console, {
          ...console,
          log: (...args: unknown[]) => {
            messages.push(args);
          },
        })
      );

      expect(sender).toBeNull();
      expect(messages).toEqual([
        [JSON.stringify({ action: "push.unconfigured" })],
      ]);
    })
);

const Answer = Schema.Literals([
  "sent",
  "Unregistered",
  "ExpiredToken",
  "BadDeviceToken",
  "TopicDisallowed",
  "InvalidProviderToken",
  "timeout",
  "Unregistered400",
  "ExpiredToken500",
]);

const Step = Schema.Struct({
  answer: Answer,
  token: Schema.Literals(["aa11", "bb22"]),
});

const deadAtOnce = new Set(["Unregistered", "ExpiredToken"]);

const outcomeOf = (
  answer: typeof Answer.Type,
  environment: "sandbox" | "production"
): PushOutcome => {
  if (answer === "sent") {
    return { sent: true };
  }

  if (answer === "timeout") {
    return { cause: { environment, transport: "timeout" }, sent: false };
  }

  if (answer === "Unregistered400" || answer === "ExpiredToken500") {
    return {
      cause: {
        environment,
        reason: answer.slice(0, -3),
        status: Number(answer.slice(-3)),
      },
      sent: false,
    };
  }

  return {
    cause: {
      environment,
      reason: answer,
      status: deadAtOnce.has(answer) ? 410 : 400,
    },
    sent: false,
  };
};

const tidTail = "234567abcdefghijklmnopqrstuvwxyz";

interface TokenModel {
  failures: number;
  seq: number;
  stale: boolean;
  token: string | undefined;
}

it.effect.prop(
  "models the stale-token policy across restarts: a 410 token parks at once, BadDeviceToken after the limit, each is reported once, a success or a new token resumes, and every failure logs its cause",
  {
    environment: Schema.Literals(["sandbox", "production"]),
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(1), Schema.isMaxLength(30))
    ),
  },
  ({ environment, steps }) =>
    Effect.gen(function* model() {
      let journal = "{}";
      const outer = yield* Effect.context();

      const commands: AsyncCommand<TokenModel, object>[] = steps.map(
        (step) => ({
          check: () => true,
          run: async (state) => {
            const lines: unknown[] = [];
            const sends: string[] = [];
            const outcome = outcomeOf(step.answer, environment);

            state.seq += 1;

            // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- asyncModelRun requires a Promise command.
            await Effect.runPromiseWith(outer)(
              Effect.gen(function* pass() {
                const prior = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(PushAttempts)
                )(journal);

                const notice = yield* Schema.decodeUnknownEffect(Push.Notice)({
                  admissionSeq: state.seq,
                  body: "New sealed message",
                  environment,
                  messageId: `222222222222${tidTail[state.seq] ?? "z"}`,
                  title: "Rat King",
                  token: step.token,
                });

                yield* dispatchPush(
                  prior,
                  [{ name: "phone-fixture", notice }],
                  (value) =>
                    Effect.sync(() => {
                      sends.push(value.token);

                      return outcome;
                    }),
                  (next) =>
                    Effect.sync(() => {
                      journal = JSON.stringify(next);
                    })
                ).pipe(
                  Effect.provideService(Console.Console, {
                    ...console,
                    log: (line: string) => {
                      if (line.includes("push.stale")) {
                        expect(journal).toContain('"stale":true');
                      }

                      lines.push(JSON.parse(line));
                    },
                  })
                );
                yield* TestClock.adjust(61_000);
              })
            );

            expect(journal).not.toContain(step.token);

            if (state.stale && state.token === step.token) {
              expect(sends).toEqual([]);
              expect(lines).toEqual([]);

              return;
            }

            expect(sends).toEqual([step.token]);

            if (outcome.sent) {
              Object.assign(state, {
                failures: 0,
                stale: false,
                token: undefined,
              });
              expect(lines).toEqual([
                { action: "push.sent", name: "phone-fixture" },
              ]);

              return;
            }

            expect(lines[0]).toEqual({
              action: "push.failed",
              name: "phone-fixture",
              ...outcome.cause,
            });

            const failures = state.token === step.token ? state.failures : 0;
            const reason = outcome.cause.reason ?? "";
            const dead = outcome.cause.status === 410 && deadAtOnce.has(reason);

            if (dead || reason === "BadDeviceToken") {
              Object.assign(state, {
                failures: failures + 1,
                stale: dead || failures + 1 >= BAD_TOKEN_LIMIT,
                token: step.token,
              });
              expect(lines.slice(1)).toEqual(
                state.stale
                  ? [
                      {
                        action: "push.stale",
                        environment,
                        failures: state.failures,
                        name: "phone-fixture",
                        reason,
                      },
                    ]
                  : []
              );

              return;
            }

            if (state.token !== step.token) {
              Object.assign(state, {
                failures: 0,
                stale: false,
                token: undefined,
              });
            }

            expect(lines).toHaveLength(1);
          },
          toString: () => JSON.stringify(step),
        })
      );

      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({
            model: { failures: 0, seq: 0, stale: false, token: undefined },
            real: {},
          }),
          commands
        )
      );
    })
);

it.effect.prop(
  "a journal written before token health existed still decodes and pushes",
  {
    admissionSeq: Schema.Int.check(
      Schema.isBetween({ maximum: 9, minimum: 1 })
    ),
  },
  ({ admissionSeq }) =>
    Effect.gen(function* legacy() {
      const prior = yield* Schema.decodeUnknownEffect(PushAttempts)({
        "phone-fixture": { admissionSeq, at: 0, messageId: "2222222222220" },
      });

      const sent: number[] = [];

      const notice = yield* Schema.decodeUnknownEffect(Push.Notice)({
        admissionSeq: 10,
        body: "New sealed message",
        environment: "production",
        messageId: "222222222222z",
        title: "Rat King",
        token: "cc33",
      });

      yield* TestClock.adjust(120_000);
      yield* dispatchPush(
        prior,
        [{ name: "phone-fixture", notice }],
        (value) =>
          Effect.sync(() => {
            sent.push(value.admissionSeq);

            return { sent: true as const };
          }),
        () => Effect.void
      ).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: string) => {
            expect(JSON.parse(line)).toStrictEqual({
              action: "push.sent",
              name: "phone-fixture",
            });
          },
        })
      );

      expect(sent).toEqual([10]);
    })
);
