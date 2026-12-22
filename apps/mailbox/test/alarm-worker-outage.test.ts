// @effect-diagnostics nodeBuiltinImport:off -- A raw Node server can accept a request and never answer it.
import { createServer } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import { settings } from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { alarmWorker } from "../../../stacks/nest/alarm-command.ts";
import {
  readAlarmHeartbeat,
  writeAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import { saveAlarmJournal } from "../../../stacks/nest/alarm-journal.ts";
import {
  prepareAlarmDeliveries,
  withAlarmMailTransport,
} from "../../../stacks/nest/alarm-mail.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

const Bound = Schema.Struct({ port: Schema.Int });

const hungServer = (onRequest: () => void) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer(onRequest);

      server.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      })
  ).pipe(
    Effect.flatMap((server) =>
      Schema.decodeUnknownEffect(Bound)(server.address())
    ),
    Effect.map(({ port }) => `http://127.0.0.1:${port}`)
  );

it.effect.prop(
  "the running alarm worker records a cycle spent on a hung mailbox as an outage, never as a failed cycle",
  {
    base: StageConfig,
    previous: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    recipients: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 8 })),
    ship: ShipSettings,
  },
  ({ base, previous, recipients, ship }) =>
    Effect.gen(function* hungMailbox() {
      yield* TestClock.setTime(START);

      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const state = `${root}/state`;
      const credentials = `${root}/credentials`;

      yield* fs.makeDirectory(state, { mode: 0o700 });
      yield* fs.makeDirectory(credentials, { mode: 0o700 });

      let requests = 0;

      const origin = yield* hungServer(() => {
        requests += 1;
      });

      const operator = yield* identity("did:web:operator.invalid");

      const names = Array.from(
        { length: recipients },
        (_, index) => `desk-${index}`
      );

      const entries = yield* Effect.forEach(["operator", ...names], (name) =>
        Effect.gen(function* entry() {
          const who =
            name === "operator"
              ? operator
              : yield* identity(`did:web:${name}.invalid`);

          return [name, { did: who.did, document: yield* document(who) }];
        })
      );

      const service = {
        didTemplate: "did:web:{agent}.invalid",
        endpoint: origin,
        serviceDid: "did:web:service.invalid",
        state,
      };

      yield* Effect.all([
        fs.writeFileString(
          `${root}/directory.json`,
          JSON.stringify(Object.fromEntries(entries))
        ),
        fs.writeFileString(`${root}/config.json`, JSON.stringify(service)),
        fs.writeFileString(
          `${credentials}/operator-key`,
          JSON.stringify(operator)
        ),
      ]);

      const config = {
        alarm: {
          broadcast: "desk-0",
          enabled: true,
          launchd: {
            errorLog: `${root}/error.log`,
            label: "alarm.invalid",
            node: "node",
            outputLog: `${root}/output.log`,
            path: "/fixture.invalid/bin",
            source: "/fixture.invalid",
          },
          musterDesk: "desk-0",
          notify: {
            config: `${root}/config.json`,
            directory: `${root}/directory.json`,
            secret: "operator-key",
          },
          owners: settings.owners,
          sources: { doctor: false, receipts: false },
        },
        runtime: {
          ...base.runtime,
          HOME: root,
          RAT_KING_ENDPOINT: origin,
          RAT_KING_SERVICE_DID: service.serviceDid,
          RAT_KING_STATE_DIR: state,
        },
        ship: { ...ship, checkpoint: `${root}/checkpoint` },
      };

      const systemd = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          CREDENTIALS_DIRECTORY: credentials,
          RAT_KING_SECRET_SOURCE: "systemd",
        })
      );

      const pending = yield* prepareAlarmDeliveries(
        config,
        "digest.fail",
        names,
        "Measurements unavailable: liveness"
      ).pipe(
        withAlarmMailTransport,
        Effect.provide(secretStoreLayer({}).pipe(Layer.provideMerge(systemd)))
      );

      yield* saveAlarmJournal(state, { ...emptyJournal, pending });
      yield* writeAlarmHeartbeat(state, {
        at: START - 60_000,
        consecutiveFailures: previous,
        outcome: "Alarm step facts.collect failed (FleetError)",
      });

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );

      const worker = yield* alarmWorker(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(Effect.provide(systemd), Effect.forkScoped);

      const recorded = readAlarmHeartbeat(state).pipe(
        Effect.map((heartbeat) => (heartbeat?.at ?? 0) >= START)
      );

      for (let second = 0; second < 90; second += 1) {
        if (yield* recorded) {
          break;
        }

        yield* TestClock.adjust(1000);
        yield* TestClock.withLive(Effect.sleep("5 millis"));
      }

      expect(worker.pollUnsafe()).toBeUndefined();
      expect(requests).toBeGreaterThan(1);
      expect(yield* readAlarmHeartbeat(state)).toMatchObject({
        consecutiveFailures: 0,
        outcome: "Alarm notifications unavailable",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
