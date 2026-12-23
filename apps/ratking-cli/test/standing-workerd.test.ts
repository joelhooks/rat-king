import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Enroll from "@rat-king/lexicon/identity.enrollHost";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import { Transport } from "@rat-king/lexicon/transport";
import { transportLayer } from "@rat-king/mailbox-client";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { serveMailbox } from "../../mailbox/test/workerd.ts";

const SERVICE = "did:web:mail.example.invalid";

const HOST_KEY = "rat_king_fleet_host_fixture_identity";

const Printed = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({
      observedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
      ok: Schema.Boolean,
      status: Schema.optionalKey(Schema.String),
    }),
    [Schema.Record(Schema.String, Schema.Json)]
  )
);

it.live(
  "the ratking binary signs standing with its enrolled host key against the real Worker, and an unenrolled host gets a failure",
  () =>
    Effect.gen(function* realSigner() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped();
      const credentials = path.join(home, "credentials");
      const config = path.join(home, "pi.json");

      const operator = yield* identity("did:web:operator.example.invalid");

      const host = yield* identity("did:web:fixture.host.example.invalid");

      const desk = yield* identity(
        "did:web:team.desk.pi.ratking-fleet.invalid"
      );

      const front = yield* identity("did:web:front.example.invalid");

      const endpoint = yield* serveMailbox({
        DID_DOCUMENTS: JSON.stringify([
          yield* document(operator),
          yield* document(desk),
          yield* document(front),
        ]),
        NAME_STATE_VIEWS: "names,retired,snapshot",
      });

      yield* fs.makeDirectory(credentials);
      yield* fs.writeFileString(
        path.join(credentials, HOST_KEY),
        JSON.stringify(host)
      );
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          didTemplate: "did:web:{agent}.pi.ratking-fleet.invalid",
          endpoint,
          issuer: { endpoint, host: HOST_KEY },
          reserved: { front: { did: front.did } },
          serviceDid: SERVICE,
          state: path.join(home, "state"),
        })
      );

      const post = (
        signer: typeof operator,
        nsid: string,
        input: Schema.Json
      ) =>
        Transport.use((transport) =>
          transport.request({ input, method: "POST", nsid, params: undefined })
        ).pipe(
          Effect.provide(
            transportLayer(endpoint, `${SERVICE}#mailbox`, signer)
          ),
          Effect.tap((response) =>
            Effect.sync(() => {
              expect(response.status).toBe(200);
            })
          )
        );

      const ask = Effect.fn("StandingWorkerd.ask")(function* ask(name: string) {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            ["apps/ratking-cli/bin/ratking.ts", "standing", name, "--json"],
            {
              env: {
                CREDENTIALS_DIRECTORY: credentials,
                HOME: home,
                RATKING_CONFIG: config,
                RAT_KING_SECRET_SOURCE: "systemd",
              },
              extendEnv: false,
              stderr: "ignore",
              stdin: "ignore",
            }
          )
        );

        const text = yield* child.stdout.pipe(
          Stream.decodeText,
          Stream.mkString
        );

        return {
          code: Number(yield* child.exitCode),
          printed: yield* Schema.decodeEffect(Printed)(text),
        };
      }, Effect.scoped);

      const refused = yield* ask("team/desk");
      expect(refused.code).toBe(2);
      expect(refused.printed).toMatchObject({
        error: { tag: "StandingUnavailable" },
        ok: false,
      });

      yield* post(
        operator,
        Enroll.Method.nsid,
        yield* Schema.encodeEffect(Enroll.Input)({
          document: yield* document(host),
        })
      );

      for (const [name, did, resolved, status] of [
        ["team/desk", desk.did, "template", "unknown"],
        ["front", front.did, "reserved", "unknown"],
        [
          "team/dekc",
          "did:web:team.dekc.pi.ratking-fleet.invalid",
          "template",
          "notFound",
        ],
      ]) {
        expect(yield* ask(name ?? "")).toEqual({
          code: 0,
          printed: {
            command: "standing",
            did,
            name,
            observedAt: null,
            ok: true,
            resolved,
            status,
          },
        });
      }

      const now = yield* Clock.currentTimeMillis;

      yield* post(desk, Acquire.Method.nsid, {
        did: desk.did,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "fixture",
        },
      });

      const live = yield* ask("team/desk").pipe(
        Effect.repeat({
          schedule: Schedule.recurs(5),
          until: ({ printed }) => printed.status === "live",
        })
      );

      expect(live.printed).toMatchObject({
        did: desk.did,
        ok: true,
        status: "live",
      });
      expect(Date.parse(live.printed.observedAt ?? "")).toBeGreaterThanOrEqual(
        now
      );
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  60_000
);
