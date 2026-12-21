import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeIdentity } from "../../tools/cf-measure/identities.ts";

it.live.prop(
  "preview keeps its one Worker; only standby schedules the replica drain",
  { suffix: Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 1 })) },
  ({ suffix }) =>
    Effect.gen(function* planGraphs() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const [hosted, service, a, b] = yield* Effect.all([
        makeIdentity(`did:web:cfpreview-host-${suffix}.test.invalid`),
        makeIdentity(`did:web:cfpreview-service-${suffix}.test.invalid`),
        makeIdentity(`did:web:cfpreview-a-${suffix}.test.invalid`),
        makeIdentity(`did:web:cfpreview-b-${suffix}.test.invalid`),
      ]);

      const identity = path.join(dir, "identity");
      const documents = path.join(dir, "documents");

      const fake = {
        crv: "P-256",
        d: "unused",
        kty: "EC",
        x: "unused",
        y: "unused",
      };

      yield* fs.writeFileString(
        identity,
        JSON.stringify({ agreement: fake, did: hosted.did, signing: fake }),
        { mode: 0o600 }
      );
      yield* fs.writeFileString(documents, "[]");

      for (const target of ["preview", "standby", "rehearsal"]) {
        const env = {
          ALCHEMY_TELEMETRY_DISABLED: "1",
          CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000000",
          HOME: dir,
          PATH: process.env.PATH,
          RAT_KING_CF_IDENTITY_FILE: identity,
          RAT_KING_CF_OFFLINE_PLAN: "true",
          RAT_KING_COMMIT: "local",
          RAT_KING_DOCUMENTS: documents,
          RAT_KING_REMOTE_DID: hosted.did,
          RAT_KING_REPLICA_FIXTURE: JSON.stringify({
            hosted,
            readers: [a, b],
            service,
          }),
          RAT_KING_SERVICE_DID: service.did,
          RAT_KING_STATE_DIR: dir,
          RAT_KING_VERSION: "local",
        };

        const output = yield* spawner
          .string(
            ChildProcess.make(
              process.execPath,
              [path.join(import.meta.dirname, "cli.ts"), "plan", target],
              { env, stderr: "ignore" }
            )
          )
          .pipe(Effect.timeout("10 seconds"));

        const graph = output
          .split("\n")
          .find((line) => line.includes('{"graph":'));

        expect(graph).toContain('"id":"mailbox"');
        expect(graph?.includes('"id":"snapshots"')).toBe(target !== "preview");

        if (target !== "preview") {
          expect(graph).toContain(
            target === "standby" ? '"crons":["* * * * *"]' : '"crons":[]'
          );
          expect(output).toContain("OFFLINE_FIXTURE");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1 }, timeout: 35_000 }
);
