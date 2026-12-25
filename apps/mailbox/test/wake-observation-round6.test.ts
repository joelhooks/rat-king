import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type * as NameHealth from "@rat-king/lexicon/mailbox.nameHealth";
import { Console, DateTime, Effect, FileSystem, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import type { AlarmSettingsValue } from "../../../stacks/nest/alarm-config.ts";
import { collectDeskWake } from "../../../stacks/nest/alarm-desk-wake.ts";
import { collectDeskWakeHealth } from "../../../stacks/nest/alarm-wake-collector.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import type { StageConfigValue } from "../../../stacks/nest/stage-config.ts";
import { SecretStore } from "../cli/secrets.ts";
import { collectWakeHealth } from "./wake-health.ts";

const health = { complete: true, quietUnacked: 0, retired: false };

const fixture = Effect.fn("Test.wakeObservation")(function* wakeFixture(
  base: StageConfigValue,
  alarm: AlarmSettingsValue,
  ship: typeof ShipSettings.Type,
  n: number,
  body: typeof NameHealth.Output.Encoded = health,
  fallback?: (name: string) => Response,
  lookup: readonly string[] = [],
  lookupStatus: 200 | 500 = 200
) {
  const signer = yield* identity("did:web:operator.example.invalid");
  const target = yield* identity("did:web:target.example.invalid");
  const name = `target-${n}`;

  const live = new Map(
    yield* Effect.all(
      lookup.map((entry) =>
        Effect.gen(function* liveEntry() {
          const found = yield* identity(`did:web:${entry}.example.invalid`);

          return [
            entry,
            { did: found.did, document: yield* document(found), name: entry },
          ] as const;
        })
      )
    )
  );

  const settings = {
    didTemplate: "did:web:example.invalid:{agent}",
    endpoint: "https://mailbox.example.invalid",
    serviceDid: "did:web:service.example.invalid",
  };

  const entries = {
    operator: { did: signer.did, document: yield* document(signer) },
    [name]: { did: target.did, document: yield* document(target) },
  };

  const config = {
    ...base,
    alarm: {
      ...alarm,
      notify: {
        config: "/fixture/config.json",
        directory: "/fixture/directory.json",
        secret: "fixture",
      },
      wakeOnMail: [],
      wakeTargets: [],
    },
    runtime: {
      ...base.runtime,
      HOME: "/fixture",
      RAT_KING_ENDPOINT: settings.endpoint,
      RAT_KING_SERVICE_DID: settings.serviceDid,
    },
    ship,
  };

  delete config.alarm.wakeUnackedMinutes;
  const seen: string[] = [];

  const observe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        FileSystem.layerNoop({
          readFileString: (file) =>
            Effect.succeed(
              JSON.stringify(
                file === "/fixture/directory.json" ? entries : settings
              )
            ),
        })
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            seen.push(url.pathname);

            if (url.pathname.endsWith("mailbox.listTraffic") && fallback) {
              return HttpClientResponse.fromWeb(request, fallback(name));
            }

            if (url.pathname.endsWith("identity.listNames")) {
              const row = live.get(url.searchParams.get("match") ?? "");

              return HttpClientResponse.fromWeb(
                request,
                Response.json(
                  { names: row === undefined ? [] : [row] },
                  { status: lookupStatus }
                )
              );
            }

            expect([name, ...live.keys()]).toContain(
              url.searchParams.get("name")
            );

            return HttpClientResponse.fromWeb(request, Response.json(body));
          })
        )
      ),
      Effect.provideService(
        SecretStore,
        SecretStore.of({
          add: () => Effect.void,
          exists: () => Effect.succeed(true),
          lease: () => Effect.succeed(JSON.stringify(signer)),
        })
      ),
      Effect.provide(NodeServices.layer)
    );

  return { config, name, observe, seen };
});

const delta = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const cases: [
  typeof StageConfig,
  typeof LaunchdAlarmSettings,
  typeof ShipSettings,
  typeof delta,
] = [StageConfig, LaunchdAlarmSettings, ShipSettings, delta];

const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

const options = { arbitrary: { runs: 18 } };

it.effect.prop(
  "an observed empty registry is different from an unavailable registry",
  [StageConfig],
  ([base]) =>
    Effect.gen(function* emptyObservation() {
      const { alarm: _alarm, ...config } = base;

      const noSecrets = Effect.provideService(
        SecretStore,
        SecretStore.of({
          add: () => Effect.die("No writes"),
          exists: () => Effect.die("No probes"),
          lease: () => Effect.die("No leases"),
        })
      );

      const noWork = Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("Empty registry must not make requests")
        )
      );

      expect(
        yield* collectWakeHealth(config).pipe(
          noSecrets,
          noWork,
          Effect.provide(NodeServices.layer)
        )
      ).toBeNull();
      expect(
        yield* collectWakeHealth(config, []).pipe(
          noSecrets,
          noWork,
          Effect.provide(NodeServices.layer)
        )
      ).toEqual([]);
    })
);

it.effect.prop(
  "previous reader targets are observed even if this pass has no reader scan",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* rememberedReader() {
      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n
      );

      const previous = [{ name, owner: `owner-${n}` }];
      expect(
        yield* observe(collectWakeHealth(config, undefined, previous))
      ).toMatchObject([{ name, owner: `owner-${n}`, retired: false }]);
      expect(seen).toHaveLength(1);
    }),
  options
);

it.effect.prop(
  "a configured reader's per-name policy survives collecting live health",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* targetPolicy() {
      const { config, name, observe } = yield* fixture(base, alarm, ship, n);
      const policy = { name, owner: `owner-${n}`, unackedMinutes: n + 1 };
      expect(
        yield* observe(
          collectWakeHealth({
            ...config,
            alarm: {
              ...config.alarm,
              wakeTargets: [policy],
              wakeUnackedMinutes: n,
            },
          })
        )
      ).toMatchObject([
        { ...policy, configured: true, defaultUnackedMinutes: n },
      ]);
    }),
  options
);

it.effect.prop(
  "an absent fleet wake threshold is not exported as a measured value",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* missingThreshold() {
      const { config, name, observe } = yield* fixture(base, alarm, ship, n);

      const results = yield* observe(
        collectWakeHealth(config, [{ name, owner: null }])
      );

      expect(results).toHaveLength(1);
      expect(results?.[0]).not.toHaveProperty("defaultUnackedMinutes");
    }),
  options
);

it.effect.prop(
  "malformed mailbox evidence stays unknown rather than claiming no pending mail or known retirement",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* malformedHealth() {
      const { config, name, observe } = yield* fixture(base, alarm, ship, n, {
        ...health,
        quietUnacked: -n,
      });

      expect(
        yield* observe(collectWakeHealth(config, [{ name, owner: null }]))
      ).toMatchObject([{ health: null, name, retired: null }]);
    }),
  options
);

it.effect.prop(
  "known retirement is retained even in the absence of turn telemetry",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* confirmedRetirement() {
      const { config, name, observe } = yield* fixture(base, alarm, ship, n, {
        ...health,
        retired: true,
      });

      expect(
        yield* observe(collectWakeHealth(config, [{ name, owner: null }]))
      ).toMatchObject([{ name, retired: true }]);
    }),
  options
);

it.effect.prop(
  "a projected last turn is usable without a legacy turn-health request",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* projectedTurn() {
      const now = 1_800_000_000_000;
      const lastTurnAt = now - n;
      yield* TestClock.setTime(now);

      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        {
          ...health,
          lastTurnStartedAt: iso(lastTurnAt),
          lease: {
            expiresAt: iso(now + 60_000),
            generation: 1,
            holder: "fixture",
          },
          oldestWake: {
            id: "2222222222222",
            recordedAt: iso(now - 18_000_000),
            sender: "did:web:operator.example.invalid",
            woke: true,
          },
        }
      );

      expect(
        yield* observe(
          collectWakeHealth(config, [
            { alive: true, name, owner: null, session: "fixture" },
          ])
        )
      ).toMatchObject([{ lastTurnAt, name }]);
      expect(seen).toHaveLength(1);
    }),
  options
);

const legacyNow = 1_800_000_000_000;

const legacyHealth = {
  ...health,
  lease: {
    expiresAt: iso(legacyNow + 60_000),
    generation: 1,
    holder: "fixture",
  },
  oldestWake: {
    id: "2222222222222",
    recordedAt: iso(legacyNow - 18_000_000),
    sender: "did:web:operator.example.invalid",
    woke: true,
  },
};

const liveReader = (name: string) => ({
  alive: true,
  name,
  owner: null,
  session: "fixture",
});

it.effect.prop(
  "legacy alarm collection projects a start timestamp rather than a newer terminal turn",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* legacyStart() {
      const started = legacyNow - n - 1;
      yield* TestClock.setTime(legacyNow);

      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        legacyHealth,
        (agent) => {
          const event = (seq: number, at: number, state: string) => ({
            body: JSON.stringify({
              $type: "sh.mschf.agentgraph.turn",
              agent,
              at: iso(at),
              session: "fixture",
              state,
              turnId: `fixture:${seq}`,
              version: "0.1",
            }),
            ciphertextSize: 0,
            messageId: "2222222222222",
            recipientDid: "did:web:operator.example.invalid",
            recipientSeq: seq,
            senderDid: "did:web:target.example.invalid",
            seq,
            state: "accepted",
            time: iso(at),
          });

          return Response.json({
            cursor: "2",
            events: [
              event(1, started, "working"),
              event(2, started + 1, "done"),
            ],
          });
        }
      );

      expect(
        yield* observe(collectWakeHealth(config, [liveReader(name)]))
      ).toMatchObject([{ lastTurnAt: started, name }]);
      expect(seen).toEqual([
        expect.stringMatching(/mailbox\.nameHealth$/u),
        expect.stringMatching(/mailbox\.listTraffic$/u),
      ]);
    }),
  options
);

it.effect.prop(
  "a failed legacy traffic read does not erase health already observed for the name",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* unavailableTraffic() {
      yield* TestClock.setTime(legacyNow);

      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        { ...legacyHealth, quietUnacked: n },
        () => new Response(null, { status: 503 })
      );

      const rows = yield* observe(
        collectWakeHealth(config, [liveReader(name)])
      );

      expect(rows).toMatchObject([
        { health: { quietUnacked: n }, name, retired: false },
      ]);
      expect(rows?.[0]).not.toHaveProperty("lastTurnAt");
      expect(seen.at(-1)).toMatch(/mailbox\.listTraffic$/u);
    }),
  options
);

it.effect.prop(
  "an explicit sender does not fetch legacy fleet traffic even for an eligible live reader",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* explicitSender() {
      yield* TestClock.setTime(legacyNow);

      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        legacyHealth,
        () => new Response(null, { status: 500 })
      );

      const restricted = {
        ...config,
        alarm: {
          ...config.alarm,
          notify: { ...config.alarm.notify, sender: "operator" },
        },
      };

      const rows = yield* observe(
        collectWakeHealth(restricted, [liveReader(name)])
      );

      expect(rows).toMatchObject([{ health: { retired: false }, name }]);
      expect(seen).toHaveLength(1);
    }),
  options
);

it.effect.prop(
  "desk collection emits one row and one request per unique opt-in name",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* uniqueDeskNames() {
      const { config, name, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n
      );

      const desks = [{ name }, { name }];
      expect(
        yield* observe(
          collectDeskWakeHealth(
            { ...config, alarm: { ...config.alarm, wakeOnMail: desks } },
            [...new Set(desks.map((desk) => desk.name))]
          )
        )
      ).toMatchObject([{ name }]);
      expect(seen).toHaveLength(1);
    }),
  options
);

it.effect.prop(
  "a desk absent from the directory snapshot is reported as unknown only when the live lookup answered, and never gets a health read",
  [...cases, Schema.Boolean],
  ([base, alarm, ship, n, answered]) =>
    Effect.gen(function* unresolvedDesk() {
      const { config, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        health,
        undefined,
        [],
        answered ? 200 : 500
      );

      const name = `missing-${n}`;

      const desks = [{ name }];

      const logs: string[] = [];

      const reason = answered
        ? "Desk wake name not in the alarm directory"
        : "Desk wake name lookup on the mailbox failed";

      const sightings = yield* observe(
        collectDeskWakeHealth(
          { ...config, alarm: { ...config.alarm, wakeOnMail: desks } },
          [name]
        )
      );

      const state = yield* collectDeskWake(
        desks,
        sightings,
        undefined,
        0,
        {
          prepare: () => Effect.die("An unresolved desk must not wake"),
          send: () => Effect.die("An unresolved desk must not wake"),
        },
        () => Effect.void
      ).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: string) => {
            logs.push(line);
          },
        })
      );

      expect(state.readings?.[`mail.wake/${name}`]).toEqual({
        evidence: reason,
        status: "unknown",
      });

      expect(logs).toEqual([
        JSON.stringify({
          action: "read_unavailable",
          name,
          reason,
          source: "desk_wake",
        }),
      ]);

      expect(seen.every((path) => path.endsWith("identity.listNames"))).toBe(
        true
      );
    }),
  options
);

it.effect.prop(
  "a desk registered after the directory snapshot resolves through the live lookup and gets its health read",
  cases,
  ([base, alarm, ship, n]) =>
    Effect.gen(function* liveLookup() {
      const fresh = `fresh-${n}`;

      const { config, observe, seen } = yield* fixture(
        base,
        alarm,
        ship,
        n,
        health,
        undefined,
        [fresh]
      );

      const sightings = yield* observe(collectDeskWakeHealth(config, [fresh]));

      expect(sightings).toMatchObject([
        { health: { complete: true }, name: fresh },
      ]);
      expect(seen.some((path) => path.endsWith("mailbox.nameHealth"))).toBe(
        true
      );
    }),
  options
);
