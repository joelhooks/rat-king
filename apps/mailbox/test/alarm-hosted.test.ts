import { promisify } from "node:util";

import { it } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Queue,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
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
import { hostedProbe } from "../../../stacks/nest/alarm-hosted-collector.ts";
import { hostedReadings } from "../../../stacks/nest/alarm-hosted.ts";
import { AlarmRefused } from "../../../stacks/nest/alarm-refusal.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
  pageDue,
} from "../../../stacks/nest/alarm.ts";
import type { AlarmPorts } from "../../../stacks/nest/alarm.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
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

it.effect.prop(
  "the hosted alarm signs only its pinned status read; disabled, mismatched and unavailable sources do not claim recovery",
  [StageConfig, AlarmSettings, Schema.Boolean],
  ([stage, alarm, busy]) =>
    Effect.gen(function* collect() {
      const reader = yield* identity("did:web:reader.invalid");
      const peer = yield* identity(did);
      const entries = { [name]: { did, document: yield* document(peer) } };
      const { hostedTarget: _target, ...other } = alarm;

      const config = {
        ...stage,
        alarm: {
          ...other,
          hostedReaderSecret: secret,
          hostedTarget,
          notify: { directory: "/example/directory", secret: "alarm.invalid" },
        },
        runtime: {
          ...stage.runtime,
          RAT_KING_AGENT_NOTICE_DESK: "desk",
          RAT_KING_AGENT_STATUS_READER_DID: reader.did,
          RAT_KING_ENDPOINT: "https://mailbox.invalid",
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
      let answer: Response | null = null;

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
        const off = yield* hostedProbe({ ...config, alarm: other });
        expect(yield* off.sample).toEqual({});

        for (const override of [
          { RAT_KING_REMOTE_AGENT: "different" },
          { RAT_KING_REMOTE_DID: reader.did },
        ]) {
          const refusal = yield* hostedProbe({
            ...config,
            runtime: { ...config.runtime, ...override },
          }).pipe(Effect.flip);

          expect(refusal.reason).toContain("RAT_KING_REMOTE_DID");
        }

        const broad = yield* hostedProbe({
          ...config,
          runtime: { ...config.runtime, RAT_KING_OPERATOR_DIDS: [reader.did] },
        }).pipe(Effect.flip);

        expect(broad.reason).toContain("non-operator");
        expect(leases).toEqual([]);
        const { sample: poll } = yield* hostedProbe(config);
        signer = peer;
        const unknown = { hosted: { name, status: null } };
        expect(yield* poll).toEqual(unknown);
        expect(calls).toEqual([]);
        signer = reader;
        const healthy = sample(7, false, busy);
        answer = Response.json({
          ...healthy,
          private: "not part of the observation",
        });
        expect(yield* poll).toEqual({ hosted: { name, status: healthy } });

        for (const failure of [
          Response.json(healthy, { status: 403 }),
          Response.json(healthy, { status: 503 }),
          Response.json({
            ...healthy,
            unsettled: { ...healthy.unsettled, ageMs: 1 },
          }),
          Response.json({}),
          new Response("not JSON"),
        ]) {
          answer = failure;
          expect(yield* poll).toEqual(unknown);
        }

        answer = null;
        const stalled = yield* poll.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(stalled)).toEqual(unknown);
        expect(new Set(calls)).toEqual(
          new Set([
            `GET https://mailbox.invalid/xrpc/${method}?did=${encodeURIComponent(did)}`,
          ])
        );
        expect(identities).toEqual(Array.from({ length: 7 }, () => reader.did));
        expect(new Set(leases)).toEqual(new Set([secret]));
        expect(hostedReadings(unknown.hosted)[key]?.status).toBe("unknown");
      }).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed(JSON.stringify(entries)),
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

const Tick = Schema.Literals(["overdue", "unknown", "clear", "missed"]);

interface Model {
  firing: boolean;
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
                  expected.push("history");
                }

                if (tick === "overdue" && !state.firing) {
                  state.episodes += 1;
                  expected.push("warn");
                }

                if (tick !== "unknown") {
                  if (state.firing && tick !== "overdue") {
                    expected.push("clear");
                  }

                  state.firing = tick === "overdue";
                }

                const status =
                  tick === "unknown"
                    ? null
                    : sample(state.episodes, state.firing, busy);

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
            model: { episodes: 5, firing: false, now: 100_000 },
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
      const envelope = yield* Schema.decodeUnknownEffect(
        Defs.EncryptedEnvelope
      )({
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
      const { hostedTarget: _removed, ...off } = settings;
      const retired = yield* alarmCycle(prior, healthy, 2, off, ports);
      expect(retired.alarms[key]).toBeUndefined();
      expect(retired.hosted).toBeUndefined();
    }),
  { arbitrary: { runs: 5 } }
);
