import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { INTAKE_RETRY_CAP_MS, WebSocketPort } from "@rat-king/mailbox-client";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Clock,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Random,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import { crashedReader } from "../../../stacks/nest/turn-crash-record.ts";
import {
  HeartbeatJson,
  ReaderHeartbeat,
} from "../../ratking-client/src/reader-health.ts";
import { runEffectModel } from "../../ratking-client/test/pass-launcher-model.ts";
import { fakeMailbox, quietSocket } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";
import { pinnedRandom, watchingSleeps, within } from "./watched-clock.ts";

const TTL_MS = 300_000;

const RETRY_BOUND_MS = 150_000;

const QUIET_CHECK_MS = 324_000;

const Case = Schema.Struct({
  holderIsSelf: Schema.Boolean,
  holderMs: Schema.Int.check(
    Schema.isBetween({ maximum: 1_000_000, minimum: 0 })
  ),
  outageMs: Schema.Int.check(
    Schema.isBetween({ maximum: 420_000, minimum: 20_000 })
  ),
  outageStartMs: Schema.Int.check(
    Schema.isBetween({ maximum: 60_000, minimum: 0 })
  ),
  slow: Schema.Boolean,
  successor: Schema.Boolean,
});

interface Server {
  holder: string;
  listed: boolean;
  outageFrom: number;
  outageUntil: number;
  serial: number;
  until: number;
}

const settle = TestClock.withLive(Effect.sleep("5 millis"));

const fixtureState = FileSystem.FileSystem.use((fs) =>
  fs.makeTempDirectoryScoped()
).pipe(Effect.provide(NodeServices.layer));

const memoryFiles = () => {
  const files = new Map<string, string>();
  const absent = FileSystem.makeNoop({});
  let folders = 0;

  return FileSystem.makeNoop({
    exists: (file) => Effect.sync(() => files.has(file)),
    makeDirectory: () => Effect.void,
    makeTempDirectory: ({ directory = "", prefix = "" } = {}) =>
      Effect.sync(() => {
        folders += 1;

        return `${directory}/${prefix}${String(folders).padStart(6, "0")}`;
      }),
    readFileString: (file) =>
      Effect.suspend(() => {
        const value = files.get(file);

        return value === undefined
          ? absent.readFileString(file)
          : Effect.succeed(value);
      }),
    remove: (file) =>
      Effect.sync(() => {
        files.delete(file);
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        const value = files.get(from);

        if (value !== undefined) {
          files.set(to, value);
          files.delete(from);
        }
      }),
    writeFileString: (file, text) =>
      Effect.sync(() => {
        files.set(file, text);
      }),
  });
};

const stamp = (until: number) => DateTime.formatIso(DateTime.makeUnsafe(until));

const respond = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: typeof Schema.Json.Type,
  status = 200
) => HttpClientResponse.fromWeb(request, Response.json(body, { status }));

const decode = <A, I>(
  schema: Schema.Codec<A, I>,
  request: Parameters<typeof respond>[0]
) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
        new TextDecoder().decode(request.body.body)
      ).pipe(Effect.orDie)
    : Effect.die("no body");

const LEASE_ID = "3mxcx45mn7sxx";

const matchesLease = (
  server: Server,
  fence: { readonly generation?: number; readonly leaseId?: string }
) => fence.generation === server.serial && fence.leaseId === LEASE_ID;

const resumesLease = (server: Server, input: typeof Acquire.Input.Type) =>
  matchesLease(server, input) &&
  "sessionId" in input.harness &&
  input.harness.sessionId === server.holder;

const lease = (server: Server, did: string) => ({
  did,
  expiresAt: stamp(server.until),
  generation: server.serial,
  harness: {
    $type: "sh.mschf.ratking.runtime.lease#pi",
    sessionId: server.holder,
  },
  leaseId: LEASE_ID,
});

const serve = (
  server: Server,
  session: string,
  slow: boolean,
  beforeList?: (now: number) => void
) => {
  const mailbox = fakeMailbox("accept");

  return HttpClient.make((request) =>
    Effect.gen(function* handle() {
      const nsid = new URL(request.url).pathname;
      const now = yield* Clock.currentTimeMillis;
      const held = server.until > now;

      if (nsid.endsWith(".list")) {
        beforeList?.(now);
      }

      if (now >= server.outageFrom && now < server.outageUntil) {
        return slow
          ? yield* Effect.never
          : respond(request, { error: "MailboxUnavailable" }, 503);
      }

      if (nsid.endsWith(".acquireLease")) {
        const input = yield* decode(Acquire.Input, request);

        if (held && !resumesLease(server, input)) {
          return respond(request, { error: "LeaseHeld" }, 409);
        }

        if (!held) {
          server.serial += 1;
          server.holder = session;
        }

        server.until = now + TTL_MS;

        return respond(request, { lease: lease(server, input.did) });
      }

      if (nsid.endsWith(".renewLease")) {
        const input = yield* decode(Renew.Input, request);

        if (!held || !matchesLease(server, input)) {
          return respond(request, { error: "LeaseExpired" }, 409);
        }

        server.until = now + TTL_MS;

        return respond(request, { lease: lease(server, input.did) });
      }

      if (nsid.endsWith(".releaseLease")) {
        const input = yield* decode(Release.Input, request);

        if (!held || !matchesLease(server, input)) {
          return respond(request, { error: "LeaseMismatch" }, 409);
        }

        server.until = now;

        return respond(request, { released: true });
      }

      if (nsid.endsWith(".resolveLease")) {
        const did = new URL(request.url).searchParams.get("did") ?? "";

        return held
          ? respond(request, { lease: lease(server, did) })
          : respond(request, { error: "LeaseNotFound" }, 404);
      }

      if (nsid.endsWith(".list")) {
        server.listed = true;
      }

      return yield* mailbox.http.execute(request);
    })
  );
};

const advance = (millis: number, settled = settle) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(millis / 1000) }),
    () => TestClock.adjust(1000).pipe(Effect.andThen(settled)),
    { discard: true }
  );

it.effect.prop(
  "a reader that finds the mailbox unavailable or slow, or a lease held by another session that later lapses, is Live within a bounded retry of the mailbox returning with no claim, in a successor or not",
  [Arbitrary.schema(Case)],
  ([scenario]) =>
    Effect.gen(function* outage() {
      const state = yield* fixtureState;
      const session = "me";
      const begin = yield* Clock.currentTimeMillis;

      const server: Server = {
        holder: scenario.holderIsSelf ? session : "other",
        listed: false,
        outageFrom: begin + scenario.outageStartMs,
        outageUntil: begin + scenario.outageStartMs + scenario.outageMs,
        serial: 1,
        until: begin + scenario.holderMs,
      };

      const readyAt = Math.max(server.until, server.outageUntil);

      const live = Effect.gen(function* observe() {
        const { reader } = yield* (yield* RatKing).status;

        return (
          ReaderState.$is("Live")(reader) &&
          Date.parse(reader.expiresAt) > server.outageUntil
        );
      });

      yield* Effect.gen(function* proof() {
        const ratking = yield* RatKing;

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session,
            successor: scenario.successor,
          },
          () => Effect.void
        );

        yield* advance(Math.max(0, readyAt - begin));

        let elapsed = 0;

        while (elapsed < RETRY_BOUND_MS && !(yield* live)) {
          yield* advance(1000);
          elapsed += 1000;
        }

        expect(yield* live).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            harness(
              state,
              serve(server, session, scenario.slow),
              [],
              {},
              memoryFiles()
            ),
            quietSocket
          )
        )
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 }, timeout: 600_000 }
);

it.effect.prop(
  "after reconnect exhaustion during an outage, an unexpired lease can be resumed using its fence",
  {
    duration: Schema.Int.check(
      Schema.isBetween({ maximum: 48_000, minimum: 40_000 })
    ),
  },
  ({ duration }) =>
    Effect.gen(function* resumeLease() {
      const state = yield* fixtureState;
      const session = "resume";

      const server: Server = {
        holder: session,
        listed: false,
        outageFrom: 0,
        outageUntil: 0,
        serial: 0,
        until: 0,
      };

      const outageStarted = yield* Deferred.make<number>();
      const drained = yield* Deferred.make<boolean>();

      const http = serve(server, session, false, (now) => {
        if (server.serial !== 1 || server.outageUntil !== 0) {
          return;
        }

        server.outageFrom = now;
        server.outageUntil = now + duration;
        Deferred.doneUnsafe(outageStarted, Effect.succeed(server.until));
      });

      yield* Effect.gen(function* proof() {
        yield* (yield* RatKing).run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session,
          },
          () => Effect.void,
          (caughtUp) => {
            if (caughtUp) {
              Deferred.doneUnsafe(drained, Effect.succeed(true));
            }
          }
        );

        const expiry = yield* Deferred.await(outageStarted);

        yield* advance(duration + 10_000 + INTAKE_RETRY_CAP_MS);
        expect(yield* Deferred.isDone(drained)).toBe(true);
        expect(server.serial).toBe(1);
        expect(server.until).toBeGreaterThan(expiry);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            harness(state, http, [], {}, memoryFiles()),
            quietSocket
          )
        )
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 3 } }
);

const Reconnect = Schema.Literals(["hang", "exhaust", "silent"]);

const recoveryClaims = {
  exhaust: "eight failed reconnects give way to a new acquire",
  hang: "an unavailable intake followed by a silent socket times out and re-acquires",
  silent: "an initially silent socket times out and re-acquires",
};

for (const fault of Reconnect.literals) {
  it.effect.prop(
    recoveryClaims[fault],
    {
      unavailable: Schema.Int.check(
        Schema.isBetween({ maximum: 6, minimum: 1 })
      ),
    },
    ({ unavailable }) =>
      Effect.gen(function* stalledIntake() {
        const state = yield* fixtureState;
        const box = fakeMailbox("accept");
        const files = memoryFiles();
        let generation = 0;
        let failed = 0;
        let connections = 0;
        let stalled = false;
        let drained = false;

        const http = HttpClient.make((request) =>
          Effect.suspend(() => {
            const path = new URL(request.url).pathname;

            if (path.endsWith(".acquireLease")) {
              generation += 1;
            }

            if (
              path.endsWith(".list") &&
              generation === 1 &&
              connections > 0 &&
              fault !== "silent"
            ) {
              failed += 1;

              return Effect.succeed(
                respond(request, { error: "MailboxUnavailable" }, 503)
              );
            }

            return box.http.execute(request);
          })
        );

        yield* Effect.gen(function* proof() {
          const ratking = yield* RatKing;
          const socket = yield* WebSocketPort;

          yield* ratking
            .run(
              {
                alive: () => true,
                env: Option.some("tester"),
                pane: Option.none(),
                pid: 1,
                session: "reconnect",
              },
              () => Effect.void,
              (caughtUp) => {
                drained = caughtUp;
              }
            )
            .pipe(
              Effect.provideService(WebSocketPort, {
                connect: (url) => {
                  connections += 1;
                  const connected = socket.connect(url);

                  if (
                    generation !== 1 ||
                    fault === "exhaust" ||
                    (fault === "hang" && failed < unavailable)
                  ) {
                    return connected;
                  }

                  return {
                    ...connected,
                    send: () => {
                      stalled = true;
                    },
                  };
                },
              })
            );

          const first = fault === "exhaust" ? () => failed > 0 : () => stalled;

          yield* runEffectModel(
            () => ({ model: { phase: 0 }, real: {} }),
            [
              Effect.gen(function* observeFault() {
                for (let tries = 0; tries < 48 && !first(); tries += 1) {
                  yield* advance(1000);
                }

                expect(first()).toBe(true);
                expect(generation).toBe(1);
              }),
              Effect.gen(function* recover() {
                const seconds = { exhaust: 60, hang: 80, silent: 66 }[fault];

                for (let tries = 0; tries < seconds; tries += 1) {
                  if (drained) {
                    break;
                  }

                  yield* advance(1000);
                }

                expect(drained).toBe(true);
                expect(generation).toBe(2);
                expect(
                  ReaderState.$is("Live")((yield* ratking.status).reader)
                ).toBe(true);
                expect(failed).toBe(
                  { exhaust: 8, hang: unavailable, silent: 0 }[fault]
                );
                expect(
                  box.calls
                    .filter((call) =>
                      /\.(?:acquireLease|releaseLease)$/u.test(call)
                    )
                    .map((call) => call.split(".").at(-1))
                ).toEqual(["acquireLease", "releaseLease", "acquireLease"]);
              }),
            ].map((step, phase) => ({
              check: (model: Readonly<{ phase: number }>) =>
                model.phase === phase,
              run: (model: { phase: number }) =>
                step.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      model.phase += 1;
                    })
                  )
                ),
              toString: () => ["fault", "recover"][phase] ?? "step",
            }))
          );
        }).pipe(
          Effect.provide(
            Layer.provideMerge(harness(state, http, [], {}, files), quietSocket)
          )
        );
      }).pipe(Effect.scoped),
    { arbitrary: { runs: 3 } }
  );
}

it.effect.prop(
  "heartbeats outlive a stalled reader, stop claiming a lapsed lease, and the watchdog restarts consumption even though the five-minute checks for missed mail still work",
  {
    leaseOffset: Schema.Int.check(
      Schema.isBetween({ maximum: 5000, minimum: 0 })
    ),
  },
  ({ leaseOffset }) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* watchdog() {
        const state = yield* fixtureState;
        const files = memoryFiles();
        const clock = yield* Clock.Clock;
        const start = yield* Clock.currentTimeMillis;

        const server: Server = {
          holder: "me",
          listed: false,
          outageFrom: 0,
          outageUntil: 0,
          serial: 0,
          until: start,
        };

        const watchdogReasons: string[] = [];
        const ready = yield* Deferred.make<boolean>();
        let stall = false;
        let stalledAt: number | undefined;
        let drained = false;

        const fs = {
          ...files,
          writeFileString: (
            path: string,
            text: string,
            options?: Parameters<typeof files.writeFileString>[2]
          ) =>
            Effect.suspend(() => {
              if (stall && path.startsWith(`${state}/leases/.tester.json.`)) {
                return Clock.currentTimeMillis.pipe(
                  Effect.tap((now) =>
                    Effect.sync(() => {
                      stalledAt ??= now;
                    })
                  ),
                  Effect.andThen(Effect.never)
                );
              }

              return files.writeFileString(path, text, options);
            }),
        };

        const readBeat = fs
          .readFileString(`${state}/readers/tester.json`)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)));

        yield* Effect.gen(function* proof() {
          const ratking = yield* RatKing;

          yield* ratking.run(
            {
              alive: () => true,
              env: Option.some("tester"),
              onState: (reader) => {
                if (ReaderState.$is("Retrying")(reader)) {
                  stall = false;
                  watchdogReasons.push(reader.reason);
                }
              },
              pane: Option.none(),
              pid: 1,
              session: "me",
            },
            () => Effect.void,
            (caughtUp) => {
              drained = caughtUp;

              if (caughtUp) {
                Deferred.doneUnsafe(ready, Effect.succeed(true));
              }
            }
          );

          yield* within("the reader to be ready", Deferred.await(ready));
          yield* sleeping(QUIET_CHECK_MS);
          const first = yield* readBeat;
          stall = true;

          yield* TestClock.adjust(TTL_MS / 2 - 1000);
          yield* advance(6000);
          expect(stalledAt).toBeDefined();

          yield* TestClock.setTime(start + QUIET_CHECK_MS);
          yield* sleeping(QUIET_CHECK_MS);
          yield* TestClock.setTime(
            (stalledAt ?? start) + TTL_MS + 60_000 + leaseOffset
          );
          const later = yield* readBeat;
          expect(DateTime.toEpochMillis(later.updatedAt)).toBeGreaterThan(
            DateTime.toEpochMillis(first.updatedAt)
          );
          expect(watchdogReasons).toEqual([]);
          expect(server.serial).toBe(1);

          yield* TestClock.setTime(start + 2 * QUIET_CHECK_MS);
          yield* sleeping(QUIET_CHECK_MS);
          yield* TestClock.setTime((stalledAt ?? start) + 2 * TTL_MS);
          yield* advance(10_000);
          expect(watchdogReasons).toEqual([
            "Reader made no progress for two lease TTLs",
          ]);
          expect(later.state).not.toBe("Live");
          expect(server.serial).toBe(2);
          expect(drained).toBe(true);
        }).pipe(
          Effect.provide(
            Layer.provideMerge(
              harness(state, serve(server, "me", false), [], {}, fs),
              quietSocket
            ).pipe(
              Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
              Layer.provideMerge(Layer.succeed(Random.Random, pinnedRandom))
            )
          )
        );
      })
    ).pipe(Effect.scoped),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "a planned mid-lease outage of 20–150 seconds transitions through retrying to live without a takeover or synthetic crashed turn",
  {
    duration: Schema.Int.check(
      Schema.isBetween({ maximum: 150_000, minimum: 20_000 })
    ),
    slow: Schema.Boolean,
    start: Schema.Int.check(
      Schema.isBetween({ maximum: 150_000, minimum: 140_000 })
    ),
  },
  ({ duration, start, slow }) =>
    Effect.gen(function* plannedStop() {
      const state = yield* fixtureState;
      const begin = yield* Clock.currentTimeMillis;
      const transitions: string[] = [];
      const firstLive = yield* Deferred.make<boolean>();
      let leaseUntil = begin + TTL_MS;

      const server: Server = {
        holder: "me",
        listed: false,
        outageFrom: begin + start,
        outageUntil: begin + start + duration,
        serial: 0,
        until: begin,
      };

      yield* Effect.gen(function* proof() {
        const ratking = yield* RatKing;

        yield* ratking.run(
          {
            alive: () => true,
            env: Option.some("tester"),
            onState: (reader) => {
              transitions.push(reader._tag);

              if (ReaderState.$is("Live")(reader)) {
                leaseUntil = Date.parse(reader.expiresAt);

                if (server.listed) {
                  Deferred.doneUnsafe(firstLive, Effect.succeed(true));
                }
              }
            },
            owner: Option.some("desk"),
            pane: Option.none(),
            pid: 1,
            session: "me",
          },
          () => Effect.void
        );

        yield* Deferred.await(firstLive);
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(crypto.subtle, "sign")
              .mockResolvedValue(new ArrayBuffer(64))
          ),
          (signing) =>
            Effect.sync(() => {
              signing.mockRestore();
            })
        );

        const invariant = Effect.gen(function* invariant() {
          const { reader } = yield* ratking.status;
          const now = yield* Clock.currentTimeMillis;

          const beat = ReaderHeartbeat.make({
            acquisitionSince: DateTime.makeUnsafe(begin),
            generation: server.serial,
            lastConsumeOk: DateTime.makeUnsafe(begin),
            lastError: null,
            leaseHeldSince: null,
            leaseTtlMs: TTL_MS,
            leaseUntil: DateTime.makeUnsafe(leaseUntil),
            name: "tester",
            owner: "desk",
            pid: 1,
            session: "me",
            startedAt: DateTime.makeUnsafe(begin),
            state: reader._tag,
            updatedAt: DateTime.makeUnsafe(now),
          });

          expect(
            crashedReader(beat, now, {
              backup: { end: server.outageUntil, start: server.outageFrom },
            })
          ).toBeUndefined();
          expect(transitions).not.toContain("SendOnly");
          expect(transitions).not.toContain("Refused");
          expect(server.holder).toBe("me");
          expect(server.serial).toBeLessThanOrEqual(2);
        });

        yield* runEffectModel(
          () => ({ model: { phase: 0 }, real: {} }),
          [start, duration, 160_000].map((millis, phase) => ({
            check: (model: Readonly<{ phase: number }>) =>
              model.phase === phase,
            run: (model: { phase: number }) =>
              advance(millis).pipe(
                Effect.andThen(invariant),
                Effect.tap(() =>
                  Effect.sync(() => {
                    model.phase += 1;
                  })
                )
              ),
            toString: () => ["live", "outage", "recovered"][phase] ?? "step",
          }))
        );

        expect(ReaderState.$is("Live")((yield* ratking.status).reader)).toBe(
          true
        );
        expect(transitions).toContain("Retrying");
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            harness(state, serve(server, "me", slow), [], {}, memoryFiles()),
            quietSocket
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);
