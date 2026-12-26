/* oxlint-disable promise/prefer-await-to-then, promise/prefer-await-to-callbacks -- Effect.catch is typed failure handling, not a Promise callback. */
import * as AttentionReceipt from "@rat-king/lexicon/attention.receipt";
import * as Defs from "@rat-king/lexicon/defs";
import type * as Lease from "@rat-king/lexicon/runtime.lease";
import type { Scope } from "effect";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  Match,
  Option,
  Queue,
  Random,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { createMachine, initialTransition, transition } from "xstate";

import * as Deadline from "./deadline.ts";
import { MailboxClientError, clientError } from "./error.ts";
import { handoffHistory } from "./handoff-history.ts";
import type {
  AcquireRequest,
  Batch,
  LeaseFence,
  OpenedMessage,
  RatKingMailbox,
} from "./mailbox.ts";
import { retryFailure } from "./retry-metrics.ts";
import type { RetryObserver } from "./retry-metrics.ts";

export const consumerMachine = createMachine({
  context: {},
  id: "mailbox-consumer",
  initial: "acquiring",
  states: {
    acquiring: {
      on: {
        ACQUIRED: { target: "consuming" },
        HELD: { target: "waiting" },
        REFUSED: { target: "closed" },
      },
    },
    closed: { type: "final" },
    consuming: {
      on: {
        LOST: { target: "releasing" },
        RETRYING: { target: "retrying" },
        STOP: { target: "releasing" },
      },
    },
    releasing: { on: { RELEASED: { target: "closed" } } },
    retrying: {
      on: {
        ACQUIRED: { target: "consuming" },
        LOST: { target: "releasing" },
        STOP: { target: "releasing" },
      },
    },
    waiting: { on: { RETRY: { target: "acquiring" } } },
  },
});

export interface MessageMeta {
  readonly ack: Effect.Effect<void, MailboxClientError>;
  readonly ackOutcome: Effect.Effect<
    "acked" | "settled" | "delegated" | "expired",
    MailboxClientError
  >;
  readonly late?: true;
  readonly redelivered: boolean;
  readonly receiptSeq?: number;
  readonly seq: number;
}

const ATTEMPT_MS = Deadline.LEASE_MS;

const RENEW_FLOOR_MS = 250;

const LEASE_TTL_MS = 300_000;

const RECHECK_SPREAD_MS = 5000;

const QUIET_CHECK_MS = { max: 360_000, min: 300_000 } as const;

const QUIET_REFUSALS = 3;

export const HELD_RETRY_JITTER_MS = 2000;

export const heldRetryDelay = (remaining: number, jitter: number) =>
  Math.max(1, Math.min(10_000 - HELD_RETRY_JITTER_MS, remaining) + jitter);

export const INTAKE_RETRY_FIRST_MS = 250;

export const INTAKE_RETRY_CAP_MS = 8000;

export const intakeRetryDelay = (attempt: number) =>
  Random.nextBetween(
    0,
    Math.min(
      INTAKE_RETRY_CAP_MS,
      INTAKE_RETRY_FIRST_MS * 2 ** Math.min(Math.max(attempt, 0), 10)
    )
  ).pipe(Effect.map((delay) => Duration.millis(Math.max(1, delay))));

const renewalDelay = (
  backoff: boolean,
  attempt: number,
  left: number,
  timedOut: boolean
) => {
  if (timedOut && (!backoff || left <= 2 * ATTEMPT_MS)) {
    return Effect.succeed(0);
  }

  const budget = Math.max(0, left - RENEW_FLOOR_MS);

  const ceiling = backoff
    ? Math.min(
        attempt <= 7 ? 4000 : 8000,
        1000 * 2 ** Math.min(attempt - 1, 3),
        Math.max(RENEW_FLOOR_MS, left / 4)
      )
    : Math.min(1000, budget);

  return Random.nextBetween(backoff ? ceiling / 2 : 0, ceiling).pipe(
    Effect.map((delay) => Math.max(1, Math.min(budget, delay)))
  );
};

const RELEASE_FOR_MS = 10_000;

const RELEASE_RETRY = { cap: 4000, first: 1000 } as const;

const releasePause = (retry: number) =>
  Random.nextBetween(
    0,
    Math.min(RELEASE_RETRY.cap, RELEASE_RETRY.first * 2 ** retry)
  );

const attemptTimedOut = (reason: string) =>
  new MailboxClientError({ error: "MailboxUnavailable", reason });

const TIMED_OUT = "Renewal attempt timed out";

const unavailable = (error: MailboxClientError) =>
  error.status === undefined
    ? error.error === "MailboxUnavailable" ||
      error.error === "SocketDisconnected"
    : (error.status >= 500 && error.status < 600) || error.status === 429;

const expiredRefusal = (error: MailboxClientError) =>
  error.error === "InvalidTransition" && error.reason === "Expired message";

const settledRefusal = (error: MailboxClientError) =>
  error.error === "InvalidTransition";

const releasedRefusal = (error: MailboxClientError) =>
  error.error === "LeaseMismatch";

export interface Skipped {
  readonly messageId: string;
  readonly reason: "expired" | "settled" | "unopenable";
  readonly senderDid: string;
  readonly seq: number;
}

export type Offered = "handled" | Skipped["reason"];

export interface ConsumeOptions {
  readonly heldBatch?: Batch;
  readonly onDrained?: () => Effect.Effect<void, MailboxClientError>;
  readonly onRetryMetric?: RetryObserver;
  readonly onAttentionReceipt?: (
    receipt: AttentionReceipt.MainValue
  ) => Effect.Effect<void>;
  readonly ackOnReturn?: boolean;
  readonly leaseOnly?: boolean;
  readonly idlePollInterval?: Duration.Input | undefined;
  readonly harness: Lease.MainValue["harness"];
  readonly renders?: readonly string[];
  readonly resume?: LeaseFence;
  readonly acquireAttempt?: string;
  readonly acquireLog?:
    | {
        readonly firstFailure: (reason: string) => boolean;
        readonly recovered: () => number;
      }
    | undefined;
  readonly onAcquired?: (
    lease: Lease.MainValue
  ) => Effect.Effect<void, MailboxClientError>;
  readonly afterSeq?: number;
  readonly beside?: (
    offer: (
      event: Defs.MessageEventValue
    ) => Effect.Effect<Offered, MailboxClientError>
  ) => Effect.Effect<never, MailboxClientError>;
  readonly onLease?: (
    lease: Lease.MainValue,
    progress: boolean,
    source: "acquire" | "intake" | "renew"
  ) => Effect.Effect<void, MailboxClientError, Scope.Scope>;
  readonly onRetry?: (error: MailboxClientError) => Effect.Effect<void>;
  readonly onMissedCheck?: (error: MailboxClientError) => Effect.Effect<void>;
  readonly leaseName?: string;
  readonly failOnHeld?: boolean;
  readonly retryRelease?: boolean;
  readonly renewalPolicy?: "backoff" | undefined;
  readonly unopenable?: (
    event: Defs.MessageEventValue,
    error: MailboxClientError,
    offerAgain: Effect.Effect<void, MailboxClientError>
  ) => Effect.Effect<Option.Option<OpenedMessage>, MailboxClientError>;
  readonly onSkip?: (skipped: Skipped) => Effect.Effect<void>;
  readonly onInvalidSignature?: (
    event: Defs.MessageEventValue,
    meta: MessageMeta
  ) => Effect.Effect<void, MailboxClientError>;
  readonly onUnverified?: ConsumeOptions["onInvalidSignature"];
}

export const consume = <E, R>(
  mailbox: typeof RatKingMailbox.Service,
  did: string,
  handler: (
    message: OpenedMessage,
    meta: MessageMeta
  ) => Effect.Effect<void, E, R>,
  options: ConsumeOptions
): Effect.Effect<void, E | MailboxClientError, R> =>
  Effect.scoped(
    Effect.gen(function* runConsumer() {
      let [state] = initialTransition(consumerMachine);

      const step = (event: string) =>
        Effect.sync(() => {
          [state] = transition(consumerMachine, state, { type: event });
        });

      const acquire = Effect.gen(function* acquire() {
        const now = yield* Clock.currentTimeMillis;

        const input: AcquireRequest = {
          did,
          expiresAt: DateTime.formatIso(
            DateTime.makeUnsafe(now + LEASE_TTL_MS)
          ),
          harness: options.harness,
        };

        if (options.acquireAttempt !== undefined) {
          Object.assign(input, { attempt: options.acquireAttempt });
        }

        if (options.renders !== undefined) {
          Object.assign(input, { renders: options.renders });
        }

        if (options.resume !== undefined) {
          if (options.resume.did !== did) {
            return yield* new MailboxClientError({
              reason: "Resume fence identity mismatch",
            });
          }

          Object.assign(input, {
            generation: options.resume.generation,
            leaseId: options.resume.leaseId,
          });
        }

        if (options.acquireLog === undefined) {
          yield* Effect.logInfo(
            `lease acquire-attempt name=${options.leaseName ?? did} generation=${input.generation ?? "new"} expiresAt=${input.expiresAt} reason=acquire requested`
          );
        }

        return yield* mailbox.lease.acquire(input).pipe(
          Deadline.timeoutOrElse({
            duration: ATTEMPT_MS,
            orElse: () =>
              Effect.fail(attemptTimedOut("Acquire attempt timed out")),
          }),
          Effect.tap((lease) => options.onAcquired?.(lease) ?? Effect.void),
          Effect.tap(() => options.onRetryMetric?.("acquireOk") ?? Effect.void),
          Effect.tapError(
            (error) =>
              options.onRetryMetric?.(retryFailure("acquire", error)) ??
              Effect.void
          ),
          Effect.tapError((error) =>
            options.acquireLog?.firstFailure(error.error ?? error.reason) ===
            false
              ? Effect.void
              : Effect.logInfo(
                  `lease acquire-failed name=${options.leaseName ?? did} generation=${input.generation ?? "new"} expiresAt=${input.expiresAt} reason=${JSON.stringify(error.error ?? error.reason)}`
                )
          ),
          Effect.catchIf(
            (error) => error.error === "LeaseHeld",
            (error) =>
              Effect.gen(function* waitHolder() {
                if (options.failOnHeld === true) {
                  yield* step("REFUSED");

                  return yield* Effect.fail(error);
                }

                yield* step("HELD");

                const holder = yield* mailbox.lease.resolve(did).pipe(
                  Deadline.timeout(ATTEMPT_MS),
                  Effect.mapError(clientError),
                  Effect.catchIf(
                    (failure) => failure.error === "LeaseNotFound",
                    () => Effect.void
                  )
                );

                const current = yield* Clock.currentTimeMillis;

                const jitter = yield* Random.nextIntBetween(
                  0,
                  HELD_RETRY_JITTER_MS
                );

                const remaining =
                  holder === undefined
                    ? 0
                    : Date.parse(holder.expiresAt) - current;

                yield* Effect.interruptible(
                  Effect.sleep(heldRetryDelay(remaining, jitter))
                );

                yield* step("RETRY");

                return yield* Effect.fail(error);
              })
          )
        );
      }).pipe(
        Effect.retry(
          Schedule.spaced("0 millis").pipe(
            Schedule.while(
              ({ input }: { readonly input: MailboxClientError }) =>
                Deadline.canAttempt(ATTEMPT_MS).pipe(
                  Effect.map(
                    (fits) =>
                      fits &&
                      input.error === "LeaseHeld" &&
                      options.failOnHeld !== true
                  )
                )
            ),
            Deadline.retryBudget(ATTEMPT_MS)
          )
        )
      );

      const logLease = (
        event: string,
        lease: Lease.MainValue,
        reason: string
      ) =>
        Effect.logInfo(
          `lease ${event} name=${options.leaseName ?? did} generation=${lease.generation} expiresAt=${lease.expiresAt} reason=${JSON.stringify(reason)}`
        );

      const giveBack = (
        lease: Lease.MainValue,
        retry = 0
      ): Effect.Effect<void, MailboxClientError> =>
        mailbox.lease
          .release({
            did,
            generation: lease.generation,
            leaseId: lease.leaseId,
          })
          .pipe(
            Deadline.timeoutOrElse({
              duration: ATTEMPT_MS,
              orElse: () =>
                Effect.fail(attemptTimedOut("Release attempt timed out")),
            }),
            Effect.catchIf(
              (error) => options.retryRelease === true && unavailable(error),
              (error) =>
                Effect.gen(function* again() {
                  const pause = yield* releasePause(retry);

                  if (!(yield* Deadline.canAttempt(ATTEMPT_MS, pause))) {
                    return yield* Effect.fail(error);
                  }

                  yield* logLease(
                    "release-refused",
                    lease,
                    error.error ?? error.reason
                  );
                  yield* Effect.sleep(pause);

                  return yield* giveBack(lease, retry + 1);
                })
            )
          );

      let current: Lease.MainValue = yield* Effect.acquireRelease(
        acquire.pipe(
          Effect.tap((lease) => {
            const failed = options.acquireLog?.recovered() ?? 0;

            return logLease(
              "acquire",
              lease,
              failed === 0
                ? "acquired"
                : `acquired after failed attempts=${failed}`
            );
          })
        ),
        () =>
          Effect.gen(function* release() {
            yield* step("STOP");
            yield* giveBack(current).pipe(
              Deadline.timeoutOrElse({
                duration: RELEASE_FOR_MS,
                orElse: () => Effect.fail(attemptTimedOut("Release timed out")),
              }),
              Effect.tap(() => logLease("release", current, "scope closed")),
              Effect.catchIf(releasedRefusal, () =>
                logLease("loss", current, "release fence mismatch")
              ),
              Effect.tapError((error) =>
                logLease(
                  "release-failed",
                  current,
                  error.error ?? error.reason
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning(
                      "Mailbox lease release not confirmed",
                      error
                    )
                  )
                )
              ),
              Effect.ignore
            );
            yield* step("RELEASED");
          })
      );

      yield* step("ACQUIRED");

      if (options.onLease !== undefined) {
        yield* options.onLease(current, false, "acquire");
      }

      const fence = () => ({
        did,
        generation: current.generation,
        leaseId: current.leaseId,
      });

      const backoff = options.renewalPolicy === "backoff";
      let renewalAttempts = 0;

      const renewalSummary = (reason: string) =>
        backoff && renewalAttempts > 0
          ? `${reason} attempts=${renewalAttempts}`
          : reason;

      const lost = (error: MailboxClientError) =>
        Effect.gen(function* classifyLoss() {
          yield* step("LOST");

          const actual = yield* mailbox.lease
            .resolve(did)
            .pipe(
              Deadline.timeout("2 seconds"),
              Effect.option,
              Effect.map(Option.getOrUndefined)
            );

          const now = yield* Clock.currentTimeMillis;

          let reason = "LeaseRenewalFailed";

          if (
            error.error === "LeaseExpired" ||
            Date.parse(current.expiresAt) <= now
          ) {
            reason = "LeaseExpired";
          }

          if (
            actual !== undefined &&
            (actual.leaseId !== current.leaseId ||
              actual.generation !== current.generation)
          ) {
            reason = "LeaseTakenOver";
          }

          let event = reason === "LeaseExpired" ? "lapse" : "loss";

          if (reason === "LeaseRenewalFailed" && unavailable(error)) {
            event = "retry";
          }

          yield* logLease(
            event,
            current,
            renewalSummary(`${reason}: ${error.reason}`)
          );

          return yield* Effect.fail(
            new MailboxClientError({ error: reason, reason: error.reason })
          );
        });

      const rechecks = yield* Queue.sliding<boolean>(1);
      let renewalFailed = false;
      let askedQuietly = false;
      let quietRefusals = 0;
      let intakeFailureSince: number | null = null;
      let intakeVerifiedAt: number | null = null;
      let checkpoint = options.afterSeq ?? 0;

      const retrying = (error: MailboxClientError, intakeFailed = false) =>
        Effect.gen(function* reportRetry() {
          if (!unavailable(error)) {
            return;
          }

          if (intakeFailed && intakeFailureSince === null) {
            intakeFailureSince = yield* Clock.currentTimeMillis;
          }

          yield* step("RETRYING");
          yield* options.onRetry?.(error) ?? Effect.void;
        });

      const recovered = (renewed: boolean) =>
        Effect.gen(function* recoverReader() {
          const progress =
            !renewed ||
            (intakeFailureSince === null &&
              intakeVerifiedAt !== null &&
              quietRefusals < QUIET_REFUSALS);

          if (!renewed) {
            intakeFailureSince = null;
            intakeVerifiedAt = yield* Clock.currentTimeMillis;
          }

          if (progress) {
            yield* step("ACQUIRED");
          }

          yield* (
            options.onLease?.(
              current,
              progress,
              renewed ? "renew" : "intake"
            ) ?? Effect.void
          );
        });

      const renew = Effect.gen(function* renew() {
        const now = yield* Clock.currentTimeMillis;
        const remaining = Date.parse(current.expiresAt) - now;

        if (remaining <= 0) {
          return yield* new MailboxClientError({
            error: "LeaseExpired",
            reason: "Lease expired before renewal",
          });
        }

        yield* Effect.sleep(Math.max(1, Math.floor(remaining / 2)));
        renewalAttempts = 0;
        const renewedAt = yield* Clock.currentTimeMillis;

        const renewal = {
          ...fence(),
          expiresAt: DateTime.formatIso(
            DateTime.makeUnsafe(renewedAt + LEASE_TTL_MS)
          ),
        };

        if (options.renders !== undefined) {
          Object.assign(renewal, { renders: options.renders });
        }

        current = yield* Effect.suspend(() =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((time) => {
              const left = Date.parse(current.expiresAt) - time;

              if (left <= 0) {
                return Effect.fail(
                  new MailboxClientError({
                    error: "LeaseExpired",
                    reason: "Lease expired during renewal retries",
                  })
                );
              }

              renewalAttempts += 1;

              return (
                backoff
                  ? Effect.void
                  : logLease("renew-attempt", current, "renew requested")
              ).pipe(
                Effect.andThen(mailbox.lease.renew(renewal)),
                Deadline.timeoutOrElse({
                  duration: Math.min(left, ATTEMPT_MS),
                  orElse: () =>
                    Effect.fail(
                      left > ATTEMPT_MS
                        ? attemptTimedOut(TIMED_OUT)
                        : new MailboxClientError({
                            error: "LeaseExpired",
                            reason: "Renewal exceeded lease expiry",
                          })
                    ),
                })
              );
            })
          )
        ).pipe(
          Effect.tapError(
            (error) =>
              options.onRetryMetric?.(retryFailure("renew", error)) ??
              Effect.void
          ),
          Effect.tapError((error) =>
            (backoff && renewalAttempts > 1
              ? Effect.void
              : logLease("renew-failed", current, error.reason)
            ).pipe(
              Effect.andThen(retrying(error)),
              Effect.andThen(
                Effect.sync(() => {
                  renewalFailed = true;
                })
              )
            )
          ),
          Effect.retry(
            Schedule.spaced("1 second").pipe(
              Schedule.setInputType<MailboxClientError>(),
              Schedule.modifyDelay(({ input, attempt }) =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((time) =>
                    renewalDelay(
                      backoff,
                      attempt,
                      Date.parse(current.expiresAt) - time,
                      input.reason === TIMED_OUT
                    )
                  )
                )
              ),
              Schedule.while(
                ({
                  input,
                  duration,
                }: Schedule.Metadata<unknown, MailboxClientError>) =>
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((time) =>
                      Deadline.canAttempt(
                        RENEW_FLOOR_MS,
                        Duration.toMillis(duration)
                      ).pipe(
                        Effect.map(
                          (fits) =>
                            fits &&
                            unavailable(input) &&
                            Date.parse(current.expiresAt) - time >=
                              RENEW_FLOOR_MS + Duration.toMillis(duration)
                        )
                      )
                    )
                  )
              )
            )
          )
        );
        yield* logLease("renew", current, renewalSummary("renewed"));
        renewalAttempts = 0;

        yield* recovered(true);

        if (renewalFailed) {
          renewalFailed = false;
          yield* Queue.offer(rechecks, true);
        }

        return yield* Effect.void;
      }).pipe(Effect.repeat(Schedule.spaced("0 millis")), Effect.catch(lost));

      const handed = handoffHistory();

      const acceptance = yield* Semaphore.make(1);
      const context = yield* Effect.context<R>();

      const lostOnMismatch = (
        error: E | MailboxClientError
      ): Effect.Effect<never, E | MailboxClientError> =>
        Schema.is(MailboxClientError)(error) && error.error === "LeaseMismatch"
          ? lost(error)
          : Effect.fail(error);

      const accept = (event: Defs.MessageEventValue, late: boolean) =>
        Effect.gen(function* acceptEvent() {
          const key = JSON.stringify([
            event.receipt.message.senderDid,
            event.receipt.message.messageId,
          ]);

          if (options.ackOnReturn === false && handed.has(key)) {
            return "handled" as const;
          }

          const { onSkip, unopenable } = options;

          const skip = (reason: Skipped["reason"]) =>
            late || onSkip === undefined
              ? Effect.void
              : onSkip({
                  messageId: event.receipt.message.messageId,
                  reason,
                  senderDid: event.receipt.message.senderDid,
                  seq: event.seq,
                });

          const rejectionHandler = (error: MailboxClientError) =>
            Match.value(error.error).pipe(
              Match.when("InvalidSignature", () => options.onInvalidSignature),
              Match.whenOr(
                "UnknownSender",
                "UnsignedMessage",
                () => options.onUnverified
              ),
              Match.orElse(() => null)
            ) ?? null;

          const markDelivered = Effect.suspend(() =>
            mailbox.deliver({
              ...fence(),
              message: event.receipt.message,
            })
          ).pipe(
            Effect.map(({ receipt }) =>
              Match.value(receipt.state).pipe(
                Match.when("expired", () => Option.some("expired" as const)),
                Match.when("acked", () => Option.some("settled" as const)),
                Match.orElse(() => Option.none())
              )
            ),
            Effect.catchIf(expiredRefusal, () =>
              Effect.succeed(Option.some("expired" as const))
            ),
            Effect.catchIf(settledRefusal, () =>
              Effect.succeed(Option.some("settled" as const))
            )
          );

          type OpenResult =
            | { readonly kind: "opened"; readonly message: OpenedMessage }
            | {
                readonly kind: "rejected";
                readonly reject: NonNullable<
                  ConsumeOptions["onInvalidSignature"]
                >;
              };

          const candidate = yield* mailbox
            .open(event.envelope, event.receipt)
            .pipe(
              Effect.map(Option.some),
              Effect.catch((error) =>
                unopenable !== undefined && rejectionHandler(error) === null
                  ? unopenable(event, error, Effect.asVoid(markDelivered))
                  : Effect.fail(error)
              ),
              Effect.map(
                Option.map((message): OpenResult => ({
                  kind: "opened",
                  message,
                }))
              ),
              Effect.catch((error) => {
                const reject = rejectionHandler(error);

                return reject === null
                  ? Effect.fail(error)
                  : Effect.succeedSome<OpenResult>({
                      kind: "rejected",
                      reject,
                    });
              })
            );

          if (Option.isNone(candidate)) {
            yield* skip("unopenable");

            return "unopenable" as const;
          }

          const input = { ...fence(), message: event.receipt.message };
          const delivered = yield* markDelivered;

          if (Option.isSome(delivered)) {
            yield* skip(delivered.value);

            return delivered.value;
          }

          const attemptAck: MessageMeta["ackOutcome"] =
            event.receipt.delegatedTo === undefined
              ? mailbox.ack(input).pipe(
                  Effect.map(({ receipt }) =>
                    Match.value(receipt.state).pipe(
                      Match.when("acked", () => "acked" as const),
                      Match.when("expired", () => "expired" as const),
                      Match.orElse(() => "settled" as const)
                    )
                  ),
                  Effect.catchIf(
                    (error) => settledRefusal(error) && !expiredRefusal(error),
                    () => Effect.succeed("settled" as const)
                  )
                )
              : Effect.succeed("delegated" as const);

          const ack = Effect.asVoid(attemptAck);

          const ackOutcome = attemptAck.pipe(
            Effect.catchIf(expiredRefusal, () =>
              Effect.succeed("expired" as const)
            )
          );

          const meta = {
            ack,
            ackOutcome,
            receiptSeq: event.receipt.seq,
            redelivered: event.receipt.state === "delivered",
            seq: event.seq,
          };

          if (late) {
            Object.assign(meta, { late });
          }

          const handled: Effect.Effect<void, E | MailboxClientError, R> =
            candidate.value.kind === "opened"
              ? handler(candidate.value.message, meta)
              : candidate.value.reject(event, meta);

          handed.add(key);
          yield* handled.pipe(
            Effect.onError(() => Effect.sync(() => handed.delete(key)))
          );

          if (options.ackOnReturn !== false) {
            yield* ack;
          }

          return "handled" as const;
        });

      const intake = Stream.suspend(() =>
        options.heldBatch === undefined
          ? mailbox.watch(
              checkpoint,
              fence(),
              (error) => retrying(error, true),
              options.idlePollInterval,
              {
                ask: Effect.raceFirst(
                  Queue.take(rechecks).pipe(
                    Effect.andThen(Random.nextBetween(0, RECHECK_SPREAD_MS)),
                    Effect.flatMap(Effect.sleep),
                    Effect.as("renewal" as const)
                  ),
                  Random.nextBetween(
                    QUIET_CHECK_MS.min,
                    QUIET_CHECK_MS.max
                  ).pipe(
                    Effect.flatMap(Effect.sleep),
                    Effect.map(() => {
                      askedQuietly = true;

                      return "quiet" as const;
                    })
                  )
                ),
                missed: (error) =>
                  Effect.gen(function* missedCheck() {
                    askedQuietly = false;
                    quietRefusals += 1;

                    yield* Effect.logWarning(
                      `quiet check failed name=${options.leaseName ?? did} error=${error.error ?? "unknown"}`
                    );

                    yield* options.onMissedCheck?.(error) ?? Effect.void;
                    yield* unavailable(error)
                      ? Effect.void
                      : Effect.fail(error);
                  }),
                silent: (connectedMs) =>
                  Effect.logWarning(
                    `mailbox line silent name=${options.leaseName ?? did} connectedMs=${connectedMs}`
                  ),
                unannounced: ({ asked, connectedMs, waitedMs }) =>
                  Effect.logWarning(
                    `mail without notice name=${options.leaseName ?? did} waitedMs=${waitedMs} connectedMs=${connectedMs} asked=${asked}`
                  ),
              }
            )
          : Stream.make(options.heldBatch)
      ).pipe(
        Stream.tap(() =>
          Effect.suspend(() => {
            const routine =
              askedQuietly &&
              intakeFailureSince === null &&
              quietRefusals < QUIET_REFUSALS;

            askedQuietly = false;
            quietRefusals = 0;

            return routine ? Effect.void : recovered(false);
          })
        ),
        Stream.tapError((error) => retrying(error, true)),
        Stream.retry(
          Schedule.spaced("0 millis").pipe(
            Schedule.setInputType<MailboxClientError>(),
            Schedule.modifyDelay(({ attempt }) =>
              intakeRetryDelay(attempt - 1)
            ),
            Schedule.while(
              ({
                input,
                duration,
              }: Schedule.Metadata<unknown, MailboxClientError>) =>
                Clock.currentTimeMillis.pipe(
                  Effect.map(
                    (now) =>
                      unavailable(input) &&
                      intakeFailureSince !== null &&
                      now - intakeFailureSince + Duration.toMillis(duration) <
                        LEASE_TTL_MS
                  )
                )
            )
          )
        ),
        Stream.runForEach((batch) =>
          Effect.forEach(
            batch.events,
            (event) =>
              Effect.gen(function* takeIn() {
                if (
                  Schema.is(AttentionReceipt.Main)(event) &&
                  options.onAttentionReceipt !== undefined
                ) {
                  yield* options.onAttentionReceipt(event);
                }

                if (Schema.is(Defs.MessageEvent)(event)) {
                  yield* acceptance.withPermit(accept(event, false));
                }
              }),
            { discard: true }
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                checkpoint = batch.throughSeq;
              })
            ),
            Effect.andThen(() =>
              batch.hasMore !== true && options.onDrained !== undefined
                ? options.onDrained()
                : Effect.void
            )
          )
        ),
        Effect.catch(lostOnMismatch)
      );

      const beside =
        options.beside === undefined
          ? Effect.never
          : options
              .beside((event) =>
                acceptance.withPermit(accept(event, true)).pipe(
                  Effect.provideContext(context),
                  Effect.mapError((failure) =>
                    Schema.is(MailboxClientError)(failure)
                      ? failure
                      : new MailboxClientError({
                          reason: "Late message handler failed",
                        })
                  )
                )
              )
              .pipe(Effect.catch(lostOnMismatch));

      yield* options.leaseOnly === true
        ? renew
        : Effect.raceFirst(Effect.raceFirst(intake, beside), renew);
    })
  );
