/* oxlint-disable effect-tests/no-manual-effect-runtime-in-tests -- Each runtime call bridges an asyncModelRun command using the test context and its TestClock. */
/* oxlint-disable typescript/promise-function-async -- fast-check commands are Promise boundaries; the HttpClient adapter takes a callback. */
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import {
  HeartbeatJson,
  READER_STUCK_MS,
} from "@rat-king/ratking-client/reader-health";
import type { ReaderHeartbeatValue } from "@rat-king/ratking-client/reader-health";
import { SecretError, SecretStore } from "@rat-king/ratking-client/secrets";
import {
  Clock,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Redacted,
  Schema,
  Schedule,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import {
  emptySources,
  observeAlarms,
  sightReaders,
} from "../../../stacks/nest/alarm-sources.ts";
import { WebSocketPort } from "../../mailbox-client/src/watch.ts";
import { ratkingExtension } from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import { readerFooter } from "../src/tool.ts";
import {
  fakeMailbox as acceptingMailbox,
  quietSocket,
} from "./fake-mailbox.ts";
import { harness } from "./harness.ts";

const Step = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("run"),
    seconds: Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 1 })),
  }),
  Schema.Struct({ kind: Schema.Literals(["break", "heal"]) }),
]);

type StepValue = typeof Step.Type;

const baseFacts: typeof AlarmFacts.Type = {
  cacheBreaches: [],
  deploy: null,
  deployKnown: true,
  digest: "ok",
  doctor: true,
  entered: null,
  health: 200,
  measurementFailed: false,
  readers: null,
  receipts: [],
  receiptsKnown: true,
  slots: { free: 100, max: 100 },
};

const realTick = TestClock.withLive(Effect.sleep("2 millis"));

const settle = TestClock.withLive(Effect.sleep("25 millis"));

const countedFiles = (fs: FileSystem.FileSystem) => {
  let busy = 0;

  const counted = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        busy += 1;
      }),
      () => operation,
      () =>
        Effect.sync(() => {
          busy -= 1;
        })
    );

  return {
    files: {
      ...fs,
      makeDirectory: (...args) => counted(fs.makeDirectory(...args)),
      makeTempDirectory: (...args) => counted(fs.makeTempDirectory(...args)),
      readFileString: (...args) => counted(fs.readFileString(...args)),
      remove: (...args) => counted(fs.remove(...args)),
      rename: (...args) => counted(fs.rename(...args)),
      writeFileString: (...args) => counted(fs.writeFileString(...args)),
    } satisfies FileSystem.FileSystem,
    idle: realTick.pipe(Effect.repeat({ until: () => busy === 0 })),
  };
};

const idleSocket = WebSocketPort.of({
  connect: () => {
    const events = new EventTarget();

    return {
      addEventListener: (type, listener, options) => {
        events.addEventListener(type, listener, options);
      },
      close: () => {},
      readyState: 1,
      removeEventListener: (type, listener) => {
        events.removeEventListener(type, listener);
      },
      send: () => {
        events.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              $type: "sh.mschf.ratking.mailbox.subscribe#notice",
              seq: 0,
            }),
          })
        );
      },
    };
  },
});

const fakeMailbox = (control: { broken: boolean }) => {
  let generation = 0;

  return HttpClient.make((request) =>
    Effect.sync(() => {
      const nsid = new URL(request.url).pathname.replace("/xrpc/", "");

      const input: unknown = Predicate.isTagged(request.body, "Uint8Array")
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : {};

      const field = (key: string) =>
        Predicate.hasProperty(input, key) ? input[key] : undefined;

      if (control.broken) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "MailboxUnavailable" }, { status: 503 })
        );
      }

      if (nsid === "sh.mschf.ratking.mailbox.list") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ events: [], throughSeq: 0 })
        );
      }

      if (
        nsid === "sh.mschf.ratking.runtime.acquireLease" ||
        nsid === "sh.mschf.ratking.runtime.renewLease"
      ) {
        if (nsid.endsWith("acquireLease")) {
          generation += 1;
        }

        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            lease: {
              did: field("did"),
              expiresAt: field("expiresAt"),
              generation,
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: "model",
              },
              leaseId: "3mxcx45mn7sex",
            },
          })
        );
      }

      return HttpClientResponse.fromWeb(
        request,
        nsid === "sh.mschf.ratking.runtime.releaseLease"
          ? Response.json({})
          : Response.json({ error: "MailboxUnavailable" }, { status: 503 })
      );
    })
  );
};

interface Model {
  now: number;
  broken: boolean;
  since: number;
  progressFloor: number;
}

const RENEW_EVERY_MS = 155_000;

it.effect.prop(
  "a reader whose consume keeps failing publishes a non-running heartbeat and readers.stuck fires after 5 minutes; a healthy reader stays quiet",
  [Schema.Array(Step)],
  ([steps]) =>
    Effect.gen(function* readerHealthModel() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const file = `${state}/readers/tester.json`;
      const { files, idle } = countedFiles(fs);
      const control = { broken: false };
      const footers: (string | undefined)[] = [];

      const readBeat = fs
        .readFileString(file)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)));

      const abandoned = [
        `${state}/readers/.publish-999999999-abcdef`,
        `${state}/readers/retries/.publish-999999999-abcdef`,
        `${state}/filters/.publish-999999999-abcdef`,
      ];

      for (const folder of abandoned) {
        yield* fs.makeDirectory(folder, { recursive: true });
      }

      yield* Effect.gen(function* proof() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(
            {
              alive: () => false,
              env: Option.some("tester"),
              onState: (reader) => {
                footers.push(readerFooter(reader));
              },
              owner: Option.some("owner-invalid"),
              pane: Option.none(),
              pid: process.pid,
              reads: true,
              session: "model-session",
            },
            () => Effect.void
          )
          .pipe(Effect.provideService(WebSocketPort, idleSocket));

        let live: Option.Option<ReaderHeartbeatValue> = Option.none();

        for (let tries = 0; tries < 2000 && Option.isNone(live); tries += 1) {
          yield* realTick;
          live = (yield* Effect.option(readBeat)).pipe(
            Option.filter((beat) => beat.state === "Live")
          );
        }

        expect(Option.isSome(live)).toBe(true);

        const processBeat = yield* fs
          .readFileString(`${state}/readers/retries/${process.pid}.json`)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)));

        expect(processBeat.pid).toBe(process.pid);
        expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o600);
        expect(processBeat.retries?.windowMs).toBe(60_000);

        if (Option.isSome(live)) {
          expect(
            live.value.retries?.buckets.some(
              (bucket) =>
                bucket.name === "tester" && bucket.counts.acquireOk === 1
            )
          ).toBe(true);
        }

        const context = yield* Effect.context();

        const advance = (seconds: number) =>
          Effect.gen(function* advanceClock() {
            for (let second = 0; second < seconds; second += 1) {
              yield* TestClock.adjust("1 second");
              yield* idle;
            }
          });

        const command = (step: StepValue): AsyncCommand<Model, object> => ({
          check: () => true,
          run: (model) =>
            Effect.runPromiseWith(context)(
              Effect.gen(function* runStep() {
                if (step.kind === "run") {
                  yield* advance(step.seconds);
                  model.now += step.seconds * 1000;
                } else if ((step.kind === "break") !== model.broken) {
                  model.broken = step.kind === "break";
                  model.since = model.now;
                  control.broken = model.broken;
                }

                yield* settle;
                yield* idle;

                const beat = yield* readBeat;
                const status = yield* ratking.status;
                const now = yield* Clock.currentTimeMillis;
                const held = model.now - model.since;

                const seen = sightReaders(
                  "host-invalid",
                  [{ alive: true, beat }],
                  now
                );

                const reading = observeAlarms(
                  emptySources,
                  { ...baseFacts, readers: { complete: true, seen } },
                  now
                ).readings["readers.stuck"];

                expect(beat.name).toBe("tester");
                expect(beat.owner).toBe("owner-invalid");
                expect(beat.pid).toBe(process.pid);
                expect(footers.at(-1) === undefined).toBe(
                  ReaderState.$is("Live")(status.reader)
                );

                if (model.broken && held > READER_STUCK_MS) {
                  expect(beat.state).not.toBe("Live");
                  expect(beat.lastError).not.toBeNull();
                  expect(reading.status).toBe("firing");

                  if (reading.status === "firing") {
                    expect(reading.evidence).toContain("tester");
                    expect(reading.evidence).toContain(beat.state);
                    expect(reading.recipients).toEqual(["owner-invalid"]);
                  }
                }

                if (!model.broken && held >= 60_000) {
                  expect(beat.state).toBe("Live");
                  model.progressFloor = Math.max(
                    model.progressFloor,
                    model.now - RENEW_EVERY_MS
                  );
                }

                if (
                  model.now - model.progressFloor <
                  READER_STUCK_MS - 10_000
                ) {
                  expect(reading.status).toBe("ok");
                }
              })
            ),
          toString: () => JSON.stringify(step),
        });

        const quiet: StepValue[] = [
          { kind: "run", seconds: 120 },
          { kind: "run", seconds: 120 },
          { kind: "run", seconds: 120 },
        ];

        const outage: StepValue[] = [
          { kind: "break" },
          { kind: "run", seconds: 120 },
          { kind: "run", seconds: 120 },
          { kind: "run", seconds: 90 },
        ];

        for (const folder of abandoned) {
          yield* realTick.pipe(
            Effect.andThen(fs.exists(folder)),
            Effect.repeat({ times: 2000, while: (left) => left })
          );
          expect(yield* fs.exists(folder)).toBe(false);
        }

        yield* Effect.promise(() =>
          asyncModelRun(
            () => ({
              model: {
                broken: false,
                now: 0,
                progressFloor: 0,
                since: -60_000,
              },
              real: {},
            }),
            [...quiet, ...steps, ...outage].map(command)
          )
        );
      }).pipe(
        Effect.provide(harness(state, fakeMailbox(control), [], {}, files))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 240_000 }
);

const LONGEST_RETRY_SECONDS = 5;

const SECONDS_LOST_TO_LATE_SLEEPS = 5;

const RETRY_STEPS = LONGEST_RETRY_SECONDS + SECONDS_LOST_TO_LATE_SLEEPS;

interface IdentityModel {
  attempts: number;
  warned: Set<string>;
}

interface IdentityHooks {
  start?: (start: SessionStart) => Promise<void>;
  end?: () => Promise<void>;
}

it.effect.prop(
  "identity failures publish the real cause, warn once per cause after three failures, and recover without a connect or restart",
  [
    Schema.Array(Schema.Literals(["first failure", "second failure"])),
    Schema.String,
  ],
  ([reasons, detail]) =>
    Effect.gen(function* identityRecoveryModel() {
      const fs = yield* FileSystem.FileSystem;
      const clock = yield* Clock.Clock;
      const state = yield* fs.makeTempDirectoryScoped();
      const { files, idle } = countedFiles(fs);

      const requests =
        yield* Queue.unbounded<Deferred.Deferred<boolean, SecretError>>();

      const changes = yield* Queue.unbounded<ReaderState>();
      const warnings: string[] = [];
      const secrets = new Map<string, string>();
      let healthy = false;
      let pending: Deferred.Deferred<boolean, SecretError>;

      const secretStore = SecretStore.of({
        add: (name, value) =>
          Effect.sync(() => {
            secrets.set(name, Redacted.value(value));
          }),
        exists: (name) =>
          Effect.gen(function* exists() {
            if (healthy) {
              return secrets.has(name);
            }

            const gate = yield* Deferred.make<boolean, SecretError>();
            yield* Queue.offer(requests, gate);

            return yield* Deferred.await(gate);
          }),
        lease: (name) => Effect.succeed(Redacted.make(secrets.get(name) ?? "")),
      });

      const mailbox = acceptingMailbox("accept");

      const layer = Layer.merge(
        harness(state, mailbox.http, [], { secretStore }, files).pipe(
          Layer.provideMerge(quietSocket)
        ),
        Layer.succeed(Clock.Clock, clock)
      );

      const hooks: IdentityHooks = {};

      const host: PiHost = {
        events: createEventBus(),
        onSessionEnd: (handler) => {
          hooks.end = handler;
        },
        onSessionStart: (handler) => {
          hooks.start = handler;
        },
        registerMessageRenderer: () => {},
        registerTool: () => {},
        sendMessage: () => {},
      };

      yield* Effect.promise(() =>
        ratkingExtension({
          facts: (session) =>
            Effect.succeed({
              alive: () => false,
              env: Option.some("tester"),
              pane: Option.none(),
              pid: 1,
              session,
              succeeds: "never-started",
              successor: true,
            }),
          layer,
          tool: Effect.succeed("ratking"),
        })(host)
      );
      const start = yield* Effect.fromOption(Option.fromNullishOr(hooks.start));
      const end = yield* Effect.fromOption(Option.fromNullishOr(hooks.end));
      yield* Effect.addFinalizer(() => Effect.promise(end));
      yield* Effect.promise(() =>
        start({
          onReaderState: (reader) => {
            Queue.offerUnsafe(changes, reader);
          },
          session: "identity-recovery",
          warn: (notice) => {
            warnings.push(notice);
          },
        })
      );
      pending = yield* TestClock.withLive(
        Queue.take(requests).pipe(Effect.timeout("3 seconds"))
      );

      const retry = Queue.take(changes).pipe(
        Effect.repeat({ until: ReaderState.$is("Retrying") })
      );

      const context = yield* Effect.context();

      const command = (
        reason: string
      ): AsyncCommand<IdentityModel, object> => ({
        check: () => true,
        run: (model) =>
          Effect.runPromiseWith(context)(
            Effect.gen(function* failAttempt() {
              yield* Deferred.fail(pending, new SecretError({ reason }));

              const reader = yield* TestClock.withLive(
                retry.pipe(Effect.timeout("3 seconds"))
              );

              model.attempts += 1;
              expect(ReaderState.$is("Retrying")(reader)).toBe(true);

              if (ReaderState.$is("Retrying")(reader)) {
                expect(reader.reason).toBe(reason);
                expect(reader.attempt).toBe(model.attempts);
                expect(reader.notice !== undefined).toBe(model.attempts >= 3);
              }

              const heartbeat = yield* TestClock.withLive(
                fs.readFileString(`${state}/readers/tester.json`).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)),
                  Effect.repeat({
                    schedule: Schedule.spaced("1 millis"),
                    until: (value) =>
                      value.state === "Retrying" &&
                      value.lastReason ===
                        reason.replaceAll(/\s+/gu, " ").trim().slice(0, 240),
                  }),
                  Effect.timeout("3 seconds")
                )
              );

              pending = yield* Effect.gen(function* advanceToRequest() {
                yield* idle;
                yield* TestClock.adjust("1 second");
                yield* idle;

                return yield* Queue.poll(requests);
              }).pipe(
                Effect.repeat({
                  schedule: Schedule.recurs(RETRY_STEPS),
                  until: Option.isSome,
                }),
                Effect.flatMap(Effect.fromOption)
              );
              expect(heartbeat.state).toBe("Retrying");
              expect(heartbeat.lastError).toBe("IdentityError");
              expect(heartbeat.lastReason).toBe(
                reason.replaceAll(/\s+/gu, " ").trim().slice(0, 240)
              );

              if (model.attempts >= 3) {
                model.warned.add(reason);
              }

              expect(warnings).toHaveLength(model.warned.size);

              for (const cause of model.warned) {
                expect(
                  warnings.filter((notice) => notice.includes(cause))
                ).toHaveLength(1);
              }

              expect(
                warnings.every(
                  (notice) =>
                    notice.includes("/ratking connect") &&
                    notice.includes("restart") &&
                    notice.includes("Retrying automatically")
                )
              ).toBe(true);
              expect(secrets.size).toBe(0);
              expect(mailbox.calls).toHaveLength(0);
            })
          ),
        toString: () => reason,
      });

      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({
            model: { attempts: 0, warned: new Set<string>() },
            real: {},
          }),
          [
            "first failure",
            "first failure",
            "first failure",
            "first failure",
            "second failure",
            "first failure",
            `long failure\n${detail}\t${"x".repeat(250)}`,
            ...reasons.slice(0, 8),
          ].map(command)
        )
      );
      healthy = true;
      yield* Deferred.succeed(pending, false);
      yield* TestClock.withLive(
        Queue.take(changes).pipe(
          Effect.repeat({ until: ReaderState.$is("Live") }),
          Effect.timeout("3 seconds")
        )
      );
      expect(secrets.size).toBe(1);
      expect(
        mailbox.calls.filter((call) => call.endsWith(".acquireLease"))
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.effect.prop(
  "old heartbeat files still decode and new reason text reaches the stuck-reader alarm",
  [Schema.String],
  ([detail]) =>
    Effect.gen(function* heartbeatCompatibility() {
      const legacy = {
        lastConsumeOk: null,
        lastError: "IdentityError",
        leaseHeldSince: null,
        name: "tester",
        owner: "owner-invalid",
        pid: 1,
        startedAt: "2000-01-01T00:00:00.000Z",
        state: "Retrying",
        updatedAt: "2000-01-01T00:06:00.000Z",
      };

      const decode = Schema.decodeUnknownEffect(HeartbeatJson);
      const old = yield* decode(JSON.stringify(legacy));
      expect(old.lastReason).toBeUndefined();

      const lastReason = `cause ${detail}`
        .replaceAll(/\s+/gu, " ")
        .trim()
        .slice(0, 240);

      const beat = yield* decode(JSON.stringify({ ...legacy, lastReason }));
      const now = Date.parse(legacy.updatedAt);
      const seen = sightReaders("host-invalid", [{ alive: true, beat }], now);

      const reading = observeAlarms(
        emptySources,
        {
          ...baseFacts,
          readers: { complete: true, seen },
        },
        now
      ).readings["readers.stuck"];

      expect(reading.status).toBe("firing");

      if (reading.status === "firing") {
        expect(reading.evidence).toContain(`(IdentityError): ${lastReason}`);
      }
    })
);
