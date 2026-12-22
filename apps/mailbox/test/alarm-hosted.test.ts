import { promisify } from "node:util";

import { it } from "@effect/vitest";
import {
  Clock,
  Console,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Queue,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import * as Defs from "../../../packages/lexicon/src/defs.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import {
  hostedProbe,
  requireHostedReading,
} from "../../../stacks/nest/alarm-hosted-collector.ts";
import { hostedReadings } from "../../../stacks/nest/alarm-hosted.ts";
import { AlarmRefused } from "../../../stacks/nest/alarm-refusal.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
  pageDue,
  runAlarmCycle,
} from "../../../stacks/nest/alarm.ts";
import type { AlarmPorts } from "../../../stacks/nest/alarm.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { SecretStore } from "../cli/secrets.ts";
import {
  authenticateClaims,
  ReplayAuthority,
  staticResolver,
} from "../src/auth.ts";

const name = "agent-one";

const key = "hosted.unsettled/agent-one";

const hostedTarget = { name, owner: "owner-a" };

const did = "did:web:one.invalid";

const secret = "reader.invalid";

const method = "sh.mschf.ratking.agent.status";

const sample = (
  episodes: number,
  overdue: boolean,
  drainInProgress: boolean
) => ({
  drainInProgress,
  unsettled: {
    ageMs: overdue ? 900_000 : null,
    episodes,
    kind: overdue ? ("delivered" as const) : null,
    lastFiredAt: episodes === 0 ? null : episodes * 1000,
    overdue,
    thresholdMs: 900_000,
  },
});

const healthy: typeof AlarmFacts.Type = {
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

it.effect.prop(
  "the hosted alarm signs only its pinned status read; disabled, mismatched and unavailable sources do not claim recovery",
  [StageConfig, AlarmSettings, Schema.Boolean],
  ([stage, alarm, busy]) =>
    Effect.gen(function* collect() {
      const reader = yield* identity("did:web:reader.invalid");
      const peer = yield* identity(did);

      const entries = {
        [name]: { did, document: yield* document(peer) },
        desk: { did: reader.did, document: yield* document(reader) },
      };

      let directory = JSON.stringify(entries);
      const { hostedTarget: _target, ...other } = alarm;

      const config = {
        ...stage,
        alarm: {
          ...other,
          enabled: true,
          hostedReaderSecret: secret,
          hostedTarget,
          notify: { directory: "/example/directory", secret: "alarm.invalid" },
        },
        runtime: {
          ...stage.runtime,
          RAT_KING_AGENT_NOTICE_DESK: "other",
          RAT_KING_AGENT_STATUS_READER_DID: reader.did,
          RAT_KING_ENDPOINT: "https://mailbox.invalid",
          RAT_KING_OBSERVER_DIDS: [],
          RAT_KING_OPERATOR_DIDS: [],
          RAT_KING_REMOTE_AGENT: name,
          RAT_KING_REMOTE_DID: did,
          RAT_KING_SERVICE_DID: "did:web:service.invalid",
        },
      };

      const resolver = Layer.merge(
        staticResolver([yield* document(reader)]),
        Layer.succeed(ReplayAuthority, { consume: () => Effect.void })
      );

      const calls: string[] = [];
      const identities: string[] = [];
      const leases: string[] = [];
      const started = yield* Deferred.make<null>();
      let signer = reader;
      let answer: Response | null = Response.json(sample(1, false, busy));

      const http = HttpClient.make((request) =>
        Effect.gen(function* handle() {
          calls.push(`${request.method} ${request.url}`);

          const claims = yield* authenticateClaims({
            audience: "did:web:service.invalid#mailbox",
            authorization: request.headers.authorization ?? null,
            now: yield* Clock.currentTimeMillis,
            nsid: method,
          }).pipe(Effect.provide(resolver), Effect.orDie);

          identities.push(claims.iss);

          if (answer === null) {
            yield* Deferred.succeed(started, null);

            return yield* Effect.never;
          }

          return HttpClientResponse.fromWeb(request, answer);
        })
      );

      yield* Effect.gen(function* probe() {
        expect(yield* hostedProbe({ ...config, alarm: other })).toEqual({});
        const poll = hostedProbe(config);

        for (const override of [
          { RAT_KING_REMOTE_AGENT: "different" },
          { RAT_KING_REMOTE_DID: reader.did },
          { RAT_KING_OPERATOR_DIDS: [reader.did] },
          { RAT_KING_OBSERVER_DIDS: [reader.did] },
          { RAT_KING_AGENT_NOTICE_DESK: "desk" },
        ]) {
          const refusal = yield* hostedProbe({
            ...config,
            runtime: { ...config.runtime, ...override },
          });

          expect(hostedReadings(refusal.hosted)[key]?.status).toBe("unknown");
          expect(refusal.hosted?.reason).toContain("RAT_KING_");
        }

        for (const override of [
          { hostedTarget: { name, owner: name } },
          { hostedReaderSecret: config.alarm.notify.secret },
        ]) {
          const refusal = yield* hostedProbe({
            ...config,
            alarm: { ...config.alarm, ...override },
          });

          expect(hostedReadings(refusal.hosted)[key]?.status).toBe("unknown");
          expect(refusal.hosted?.reason).toContain("separate");
        }

        directory = "";
        const missing = yield* poll;
        expect(hostedReadings(missing.hosted)[key]?.status).toBe("unknown");
        expect(missing.hosted?.reason).toContain("directory");

        const otherAlarm = yield* alarmCycle(
          emptyJournal,
          { ...healthy, ...missing, slots: { free: 1, max: 100 } },
          1,
          config.alarm,
          {
            prepare: () => Effect.succeed([]),
            save: () => Effect.void,
            send: () => Effect.die("nothing prepared"),
            unavailable: Effect.void,
          }
        );

        expect(otherAlarm.alarms["filer.slots"]?.value).toBe("firing");
        directory = JSON.stringify(entries);
        expect(leases).toEqual([]);
        signer = peer;
        const mismatch = yield* poll;
        expect(mismatch.hosted?.status).toBeNull();
        expect(mismatch.hosted?.reason).toContain(
          "RAT_KING_AGENT_STATUS_READER_DID"
        );
        expect(calls).toEqual([]);
        signer = reader;
        const settled = sample(7, false, busy);
        answer = Response.json({
          ...settled,
          private: "not part of the observation",
        });
        expect(yield* poll).toEqual({ hosted: { name, status: settled } });

        const fresh = poll.pipe(
          Effect.map(({ hosted }) => hostedReadings(hosted))
        );

        const gate = requireHostedReading(config.alarm, name, fresh);

        for (const overdue of [false, true]) {
          answer = Response.json(sample(8, overdue, busy));
          expect((yield* gate)[key]?.status).toBe(overdue ? "firing" : "ok");
        }

        directory = JSON.stringify({ desk: entries.desk });
        const changed = yield* gate.pipe(Effect.flip);
        expect(changed.reason).toContain("RAT_KING_REMOTE_DID");
        expect(changed.reason).toContain(
          `alarm-check --require-hosted ${name}`
        );
        directory = JSON.stringify(entries);

        for (const [failure, reason] of [
          [Response.json(settled, { status: 403 }), "HTTP 403"],
          [Response.json(settled, { status: 503 }), "HTTP 503"],
          [
            Response.json({
              ...settled,
              unsettled: { ...settled.unsettled, ageMs: 1 },
            }),
            "bad reply",
          ],
          [Response.json({}), "bad reply"],
          [new Response("private response"), "bad reply"],
          [
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.error(new Error("private response"));
                },
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(JSON.stringify(settled))
                  );
                },
              })
            ),
            "network",
          ],
          [
            Response.json({ ...settled, padding: "x".repeat(256 * 1024) }),
            "bad reply",
          ],
        ] as const) {
          answer = failure;
          const failureRead = yield* gate.pipe(Effect.flip);
          expect(failureRead.reason).toContain(reason);
          expect(failureRead.reason).not.toMatch(
            /private response|configuration/u
          );
          expect(failureRead.reason).toContain(
            `rerun alarm-check --require-hosted ${name}`
          );
        }

        const redirects: (string | undefined)[] = [];

        const redirect = yield* poll.pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, (_, init) => {
            redirects.push(init?.redirect);

            throw new TypeError("Redirect blocked");
          })
        );

        expect(redirects).toEqual(["error"]);
        expect(redirect.hosted?.status).toBeNull();
        expect(redirect.hosted?.reason).toContain("request failed");
        answer = null;
        const stalled = yield* poll.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        const timedOut = yield* Fiber.join(stalled);
        expect(timedOut.hosted?.reason).toContain("timeout");
        expect(new Set(calls)).toEqual(
          new Set([
            `GET https://mailbox.invalid/xrpc/${method}?did=${encodeURIComponent(did)}`,
          ])
        );
        expect(identities).toEqual(
          Array.from({ length: 11 }, () => reader.did)
        );
        expect(new Set(leases)).toEqual(new Set([secret]));
        expect(hostedReadings(timedOut.hosted)[key]?.status).toBe("unknown");
      }).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: () =>
              directory
                ? Effect.succeed(directory)
                : Effect.die("directory unavailable"),
          })
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(
          SecretStore,
          SecretStore.of({
            add: () => Effect.void,
            exists: () => Effect.succeed(true),
            lease: (slot) =>
              Effect.sync(() => {
                leases.push(slot);

                return JSON.stringify(signer);
              }),
          })
        )
      );
    }),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "required hosted read refuses a different or disabled target, missing data and failed measurements",
  [AlarmSettings],
  ([base]) =>
    Effect.gen(function* requireCurrent() {
      const settings = { ...base, enabled: true, hostedTarget };
      const blocked = Effect.die("must not poll another target");

      for (const request of [
        requireHostedReading(settings, "other", blocked),
        requireHostedReading({ ...settings, enabled: false }, name, blocked),
        requireHostedReading(settings, name, Effect.succeed({})),
        requireHostedReading(
          settings,
          name,
          Effect.succeed({ [key]: { status: "off" as const } })
        ),
      ]) {
        const refusal = yield* request.pipe(Effect.flip);
        expect(refusal.reason).toContain("rerun alarm-check --require-hosted");
      }

      const refuseRead = (reason: string) =>
        requireHostedReading(
          settings,
          name,
          Effect.fail(new FleetError({ reason }))
        ).pipe(Effect.flip);

      const unsafe = "Alarm journal is not a private owned file";
      expect((yield* refuseRead(unsafe)).reason).toContain(unsafe);

      const failed = yield* refuseRead(
        "Invalid alarm journal; refused to forget prior notifications: private measurement detail"
      );

      expect(failed.reason).toContain("Alarm measurements unavailable");
      expect(failed.reason).toContain("rerun alarm-check --require-hosted");
      expect(failed.reason).not.toMatch(
        /private measurement detail|configuration/u
      );
    }),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "six-minute episodes stay uncapped and count each queued warning and clear across restarts",
  [AlarmSettings],
  ([base]) =>
    Effect.gen(function* count() {
      const settings = { ...base, hostedTarget, renotifyMinutes: 120 };

      const ports: AlarmPorts<never> = {
        prepare: () => Effect.succeed([]),
        save: () => Effect.void,
        send: () => Effect.die("nothing prepared"),
        unavailable: Effect.void,
      };

      const wire = Schema.fromJsonString(AlarmJournal);
      let journal = emptyJournal;

      for (let minute = 0; minute < 18; minute += 1) {
        const prior = journal;
        const episode = Math.floor(minute / 6) + 1;
        const status = sample(episode, minute % 6 === 0, false);
        const lines: string[] = [];
        yield* TestClock.setTime(minute * 60_000);
        journal = yield* runAlarmCycle(
          prior,
          Effect.succeed({ ...healthy, hosted: { name, status } }),
          () => Effect.succeed([]),
          settings,
          ports
        ).pipe(
          Effect.provideService(Console.Console, {
            ...console,
            log: (line: string) => {
              lines.push(line);
            },
          }),
          Effect.flatMap(Schema.encodeEffect(wire)),
          Effect.flatMap(Schema.decodeEffect(wire))
        );

        if (minute % 6 === 0 || minute % 6 === 5) {
          expect(lines).toEqual([
            JSON.stringify({
              alarm: "hosted-owner-notices",
              clearsTotal: minute % 6 === 5 ? episode : episode - 1,
              key,
              warningsTotal: episode,
            }),
          ]);
        } else {
          expect(lines).toEqual([]);
        }
      }
    }),
  { arbitrary: { runs: 3 } }
);

const testEnvelope = Schema.decodeUnknownEffect(Defs.EncryptedEnvelope)({
  aad: {
    messageId: "2222222222222",
    recipientDid: "did:web:observer.invalid",
    recipientKeyId: "did:web:observer.invalid#encryption",
    senderDid: "did:web:operator.invalid",
  },
  ciphertext: { $bytes: "AQ==" },
  enc: { $bytes: "AQ==" },
  suite: { aeadId: 0, kdfId: 0, kemId: 0 },
  version: 1,
});

it.effect.prop(
  "eight hours of flapping, failed preparation or blocked delivery never build a summary backlog",
  [AlarmSettings, Schema.Boolean],
  ([base, busy]) =>
    Effect.gen(function* flood() {
      const settings = { ...base, hostedTarget, renotifyMinutes: 120 };
      const envelope = yield* testEnvelope;
      const unavailable = new FleetError({ reason: "offline" });

      for (const mode of ["flap", "slow", "unprepared", "pending"]) {
        const stalled = mode === "unprepared" || mode === "pending";
        const slow = mode === "slow";
        let journal = emptyJournal;
        const summaries: number[] = [];
        const texts: string[] = [];
        let minute = 0;

        const ports: AlarmPorts<never> = {
          prepare: (alarmKey, [recipient], text) =>
            mode === "unprepared" && minute < 300
              ? Effect.fail(unavailable)
              : Effect.succeed([
                  { envelope, key: alarmKey, recipient: recipient ?? "", text },
                ]),
          save: () => Effect.void,
          send: ({ recipient, text }) =>
            mode === "pending" && minute < 300
              ? Effect.fail(unavailable)
              : Effect.sync(() => {
                  expect(recipient).toBe(hostedTarget.owner);
                  texts.push(text ?? "");

                  if (text?.includes("counter") === true) {
                    summaries.push(minute);
                  }
                }),
          unavailable: Effect.void,
        };

        for (; minute < 480; minute += 1) {
          const status = sample(
            5 + (slow ? Math.floor(minute / 5) : minute),
            !stalled && (slow ? minute % 5 === 0 : minute % 2 === 1),
            busy
          );

          journal = yield* alarmCycle(
            journal,
            { ...healthy, hosted: { name, status } },
            minute * 60_000,
            settings,
            ports
          );

          if (stalled) {
            expect(
              journal.notices.length + journal.pending.length
            ).toBeLessThanOrEqual(1);
          }
        }

        const first = slow ? 5 : 2;

        expect(summaries).toEqual(
          stalled ? [300, 420] : [first, first + 120, first + 240, first + 360]
        );
        expect(texts).toHaveLength(stalled ? 2 : 8);
        expect(texts.join(" ")).not.toContain("cleared");

        if (mode === "unprepared") {
          expect(texts[0]).toContain("from 5 to 305");
          expect(texts[1]).toContain("from 305 to 425");
        }
      }
    }),
  { arbitrary: { runs: 2 } }
);

it.effect.prop(
  "a warning before the mailbox counter updates covers that rise, not the following one",
  [AlarmSettings],
  ([base]) =>
    Effect.gen(function* late() {
      const texts: string[] = [];

      const ports: AlarmPorts<never> = {
        prepare: (_alarmKey, _recipients, text) =>
          Effect.sync(() => {
            texts.push(text);

            return [];
          }),
        save: () => Effect.void,
        send: () => Effect.die("nothing prepared"),
        unavailable: Effect.void,
      };

      let journal = emptyJournal;
      let now = 0;

      for (const status of [
        sample(5, false, false),
        sample(5, true, false),
        sample(6, true, false),
        sample(7, true, false),
      ]) {
        now += 60_000;
        journal = yield* alarmCycle(
          journal,
          { ...healthy, hosted: { name, status } },
          now,
          { ...base, hostedTarget, renotifyMinutes: 120 },
          ports
        );
      }

      expect(texts).toEqual([
        expect.stringContaining("warn:"),
        expect.stringContaining("from 6 to 7"),
      ]);
    }),
  { arbitrary: { runs: 3 } }
);

const Tick = Schema.Literals(["overdue", "unknown", "clear", "missed"]);

interface Model {
  firing: boolean;
  good: number;
  summarized: boolean;
  episodes: number;
  now: number;
}

it.effect.prop(
  "owner alone gets warning, recovery and missed episodes across journal restarts; unknown holds the incident",
  [
    AlarmSettings,
    Schema.Array(Tick).check(Schema.isMaxLength(12)),
    Schema.Boolean,
  ],
  ([base, extra, busy]) =>
    Effect.gen(function* modelTest() {
      const settings = {
        ...base,
        broadcast: "broadcast",
        hostedTarget,
        musterDesk: "desk",
        owners: { hosted: "wrong-owner" },
        page: { node: "node", script: "fixture" },
        renotifyMinutes: 120,
      };

      const queue = yield* Queue.unbounded<Effect.Effect<void>>();

      yield* Effect.forever(Queue.take(queue).pipe(Effect.flatten)).pipe(
        Effect.forkScoped
      );

      const wire = Schema.fromJsonString(AlarmJournal);

      const commands: AsyncCommand<
        Model,
        { journal: typeof AlarmJournal.Type }
      >[] = [
        "clear",
        "overdue",
        "unknown",
        "overdue",
        "clear",
        "unknown",
        "clear",
        "clear",
        "clear",
        "clear",
        "clear",
        "missed",
        ...extra,
      ].map((tick) => ({
        check: () => true,
        run: promisify(
          (
            state: Model,
            real: { journal: typeof AlarmJournal.Type },
            complete: (error: Error | null) => void
          ) => {
            Queue.offerUnsafe(
              queue,
              Effect.gen(function* step() {
                state.now += 60_000;
                const seen: string[] = [];
                const expected: string[] = [];

                if (tick === "missed") {
                  state.episodes += 2;

                  if (!state.summarized) {
                    expected.push("history");
                    state.summarized = true;
                  }
                }

                if (tick === "overdue" && !state.firing) {
                  state.episodes += 1;
                  expected.push("warn");
                }

                state.good =
                  tick === "clear" || tick === "missed" ? state.good + 1 : 0;

                if (state.firing && state.good === 5) {
                  expected.push("clear");
                  state.firing = false;
                }

                if (tick === "overdue") {
                  state.firing = true;
                }

                const status =
                  tick === "unknown"
                    ? null
                    : sample(state.episodes, tick === "overdue", busy);

                const ports: AlarmPorts<never> = {
                  page: () => Effect.die("paged"),
                  prepare: (alarmKey, recipients, text) =>
                    Effect.sync(() => {
                      expect(alarmKey).toBe(key);
                      expect(recipients).toEqual([hostedTarget.owner]);

                      if (text.includes("warn:")) {
                        expect(text).toContain(
                          busy ? "drain in progress" : "drain idle"
                        );
                        expect(text).toContain("delivered mail age 900000");
                        seen.push("warn");
                      } else {
                        seen.push(
                          text.includes("cleared") ? "clear" : "history"
                        );
                      }

                      return [];
                    }),
                  save: () => Effect.void,
                  send: () => Effect.die("nothing prepared"),
                  unavailable: Effect.die("unexpected failure"),
                };

                real.journal = yield* alarmCycle(
                  real.journal,
                  { ...healthy, hosted: { name, status } },
                  state.now,
                  settings,
                  ports
                ).pipe(
                  Effect.flatMap(Schema.encodeEffect(wire)),
                  Effect.flatMap(Schema.decodeEffect(wire))
                );
                expect(seen).toEqual(expected);
                expect(real.journal.alarms[key]?.value === "firing").toBe(
                  state.firing
                );
                expect(real.journal.pages).toEqual([]);
              }).pipe(
                Effect.matchCause({
                  onFailure: (cause) => {
                    complete(
                      new Error("Hosted alarm command failed", { cause })
                    );
                  },
                  onSuccess: () => {
                    complete(null);
                  },
                })
              )
            );
          }
        ),
        toString: () => tick,
      }));

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: {
              episodes: 5,
              firing: false,
              good: 0,
              now: 100_000,
              summarized: false,
            },
            real: { journal: emptyJournal },
          }),
          commands
        )
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a retired owner cannot redirect a hosted warning or cause a phone page",
  [AlarmSettings],
  ([base]) =>
    Effect.gen(function* refused() {
      const envelope = yield* testEnvelope;

      const settings = { ...base, hostedTarget };
      const owners: string[] = [];

      const ports: AlarmPorts<never> = {
        prepare: (alarmKey, names, text) =>
          Effect.sync(() => {
            owners.push(...names);

            return names.map((recipient) => ({
              envelope,
              key: alarmKey,
              recipient,
              text,
            }));
          }),
        save: () => Effect.void,
        send: () =>
          Effect.fail(
            new AlarmRefused({ code: "Retired", successor: "successor" })
          ),
        unavailable: Effect.void,
      };

      const prior = yield* alarmCycle(
        emptyJournal,
        { ...healthy, hosted: { name, status: sample(3, true, false) } },
        1,
        settings,
        ports
      );

      expect(owners).toEqual([hostedTarget.owner]);

      const raised = {
        context: { lastSent: 1, severity: "critical" as const, since: 1 },
        value: "firing" as const,
      };

      expect(
        pageDue(
          [],
          key,
          raised,
          raised,
          { evidence: "fixture", severity: "critical", status: "firing" },
          900_000
        )
      ).toBe(false);

      const changed = yield* alarmCycle(
        prior,
        { ...healthy, hosted: { name, status: sample(3, true, false) } },
        2,
        { ...settings, hostedTarget: { name, owner: "owner-b" } },
        ports
      );

      expect(changed.hosted?.owner).toBe("owner-b");
      expect(owners).toEqual([hostedTarget.owner, "owner-b"]);
      const { hostedTarget: _removed, ...off } = settings;
      const retired = yield* alarmCycle(prior, healthy, 2, off, ports);
      expect(retired.alarms[key]).toBeUndefined();
      expect(retired.hosted).toBeUndefined();
    }),
  { arbitrary: { runs: 5 } }
);
