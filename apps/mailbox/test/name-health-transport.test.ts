// @effect-diagnostics nodeBuiltinImport:off -- The test server must bind the loopback address itself.
import { createServer } from "node:http";

import { NodeHttpClient, NodeHttpServer } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Health from "@rat-king/lexicon/mailbox.nameHealth";
import { Clock, Effect, FileSystem, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import { collectWakeHealth } from "../../../stacks/nest/alarm-wake-collector.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { SecretStore } from "../cli/secrets.ts";
import { authenticate, ReplayAuthority, staticResolver } from "../src/auth.ts";
import { nameHealth } from "../src/name-health.ts";
import { MailboxStore } from "../src/store.ts";
import { testStoreFor } from "./helpers.ts";

const loopback = NodeHttpServer.layer(createServer, {
  host: "127.0.0.1",
  port: 0,
});

it.effect.prop(
  "alarm retirement observations cross real HTTP, service authentication and mailbox storage without a fleet scan",
  {
    alarm: AlarmSettings,
    base: StageConfig,
    legacy: Schema.Boolean,
    retired: Schema.Boolean,
    ship: ShipSettings,
    useDefault: Schema.Boolean,
  },
  ({ alarm, base, legacy, retired, ship, useDefault }) =>
    Effect.gen(function* transportProof() {
      const sender = useDefault ? "operator" : "fixture/alarm";

      const signer = yield* identity(
        `did:web:fixture.invalid:${useDefault ? "operator" : "alarm"}`
      );

      const target = yield* identity("did:web:target.invalid");
      const signerDocument = yield* document(signer);
      const targetDocument = yield* document(target);
      const storage = yield* testStoreFor(target.did);
      const store = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const replayed = new Set<string>();
      const requests: string[] = [];
      const resolver = staticResolver([signerDocument]);

      const replay = ReplayAuthority.of({
        consume: (claims) =>
          Effect.sync(() => {
            expect(replayed.has(claims.jti)).toBe(false);
            replayed.add(claims.jti);
          }),
      });

      const setRetired = (value: boolean) =>
        store.transaction((tx) => {
          tx.setRetirement(
            value ? { by: signer.did, name: "target", retiredAt: 0 } : undefined
          );
        });

      yield* setRetired(retired);

      yield* HttpServer.serveEffect(
        Effect.gen(function* requestPath() {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://fixture.invalid");

          if (!url.pathname.startsWith("/xrpc/")) {
            return HttpServerResponse.empty({ status: 404 });
          }

          requests.push(url.pathname);
          expect(request.method).toBe("GET");
          expect(yield* request.text).toBe("");
          expect(url.pathname).toBe(Health.Method.path);

          const caller = yield* authenticate({
            audience: "did:web:service.invalid#mailbox",
            authorization: request.headers.authorization ?? null,
            now: yield* Clock.currentTimeMillis,
            nsid: Health.Method.nsid,
          }).pipe(
            Effect.provide(resolver),
            Effect.provideService(ReplayAuthority, replay)
          );

          expect(caller).toBe(signer.did);

          const params = yield* Health.decodeParams([
            ...url.searchParams.entries(),
          ]);

          expect(params).toMatchObject({
            name: "target",
            recipientDid: target.did,
          });

          const result = yield* nameHealth(storage.sql, params, caller, [
            signer.did,
          ]);

          const encoded = yield* Schema.encodeEffect(Health.Output)(result);
          const { retired: flag, ...older } = encoded;
          expect(flag).toBe(requests.length === 1 ? retired : !retired);

          return yield* HttpServerResponse.json(
            legacy
              ? older
              : {
                  ...encoded,
                  lastTurnStartedAt: "2026-01-01T00:00:00.000Z",
                }
          );
        }).pipe(Effect.orDie)
      );

      const serverUrl = new URL(
        yield* HttpServer.addressFormattedWith(Effect.succeed)
      );

      const endpoint = serverUrl.origin;

      const settings = {
        didTemplate: "did:web:fixture.invalid:{agent}",
        endpoint,
        serviceDid: "did:web:service.invalid",
      };

      const entries = {
        [sender]: { did: signer.did, document: signerDocument },
        target: { did: target.did, document: targetDocument },
      };

      const notify = {
        config: "/fixture.invalid/config.json",
        directory: "/fixture.invalid/directory.json",
        secret: alarm.notify.secret,
      };

      const config = {
        ...base,
        alarm: {
          ...alarm,
          notify: useDefault ? notify : { ...notify, sender },
          wakeTargets: [{ name: "target", owner: "owner-invalid" }],
        },
        runtime: {
          ...base.runtime,
          HOME: "/fixture.invalid",
          RAT_KING_ENDPOINT: endpoint,
          RAT_KING_SERVICE_DID: settings.serviceDid,
        },
        ship,
      };

      const observe = collectWakeHealth(config).pipe(
        Effect.provide([
          NodeHttpClient.layerUndiciOptions(),
          FileSystem.layerNoop({
            readFileString: (file) =>
              Effect.succeed(
                JSON.stringify(
                  file === "/fixture.invalid/directory.json"
                    ? entries
                    : settings
                )
              ),
          }),
        ]),
        Effect.provideService(
          SecretStore,
          SecretStore.of({
            add: () => Effect.void,
            exists: () => Effect.succeed(true),
            lease: () => Effect.succeed(JSON.stringify(signer)),
          })
        )
      );

      const first = yield* observe;
      expect(first).toHaveLength(1);
      expect(first?.[0]?.retired).toBe(legacy ? null : retired);
      expect(first?.[0]?.lastTurnAt).toBe(
        legacy ? undefined : Date.parse("2026-01-01T00:00:00.000Z")
      );
      yield* setRetired(!retired);
      const second = yield* observe;
      expect(second?.[0]?.retired).toBe(legacy ? null : !retired);
      expect(requests).toEqual([Health.Method.path, Health.Method.path]);
    }).pipe(Effect.scoped, Effect.provide(loopback))
);
