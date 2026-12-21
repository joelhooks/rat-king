import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Config, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { exportCell } from "./export.ts";

const Result = Schema.Struct({
  accepted: Schema.Boolean,
  applied: Schema.Int,
  cold: Schema.String,
  lagMs: Schema.Int,
});

it.live.prop(
  "a restored replay fence works in workerd, replay is a no-op and older cuts cannot replace a newer cut",
  { probe: Schema.NonEmptyString },
  ({ probe }) =>
    Effect.gen(function* restoreTest() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "source.sqlite");
      const host = yield* makeIdentity("did:web:cfpreview-host.test.invalid");

      const service = yield* makeIdentity(
        "did:web:cfpreview-service.test.invalid"
      );

      const origin = yield* serveLocal(
        { hosted: host, readers: [], service },
        JSON.stringify([document(host), document(service)]),
        "replica"
      );

      const bin = yield* Config.String("REPLICA_TEST_BIN").pipe(
        Config.withDefault("")
      );

      const sampled = yield* Clock.currentTimeMillis;
      let mark = "0000000000000001:0000000000000001";

      if (bin === "") {
        const db = new DatabaseSync(file);
        db.exec(
          "CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti)); INSERT INTO tokens VALUES('fixture','original',100)"
        );
        db.close();
      } else {
        expect(
          yield* spawner.exitCode(
            ChildProcess.make(path.join(bin, "fixture"), [dir])
          )
        ).toBe(0);

        const output = yield* spawner.string(
          ChildProcess.make(path.join(bin, "restore"), [
            path.join(dir, "ltx"),
            file,
          ])
        );

        expect(output.trim()).toBe(mark);
        mark = output.trim();
      }

      const cell = { binding: "AUTH_TOKENS", name: service.did } as const;

      const updated = path.join(dir, "updated.sqlite");
      let timestamp = sampled;
      const second = "0000000000000001:0000000000000002";

      const post = (watermark: string, key: string) =>
        Effect.gen(function* postFixture() {
          const { body, head } =
            watermark === mark
              ? exportCell(cell, mark, file)
              : exportCell(cell, watermark, updated, {
                  file,
                  watermark: watermark === second ? mark : second,
                });

          const objects = {
            [`pending/${watermark}/${timestamp}/${head.digest}`]: body,
          };

          return yield* Effect.promise(
            fetch.bind(globalThis, origin, {
              body: JSON.stringify({ name: service.did, objects, probe: key }),
              method: "POST",
            })
          );
        });

      const read = (watermark: string, key: string) =>
        Effect.gen(function* readResult() {
          const response = yield* post(watermark, key);
          expect(
            response.status,
            response.status === 200
              ? ""
              : yield* Effect.promise(response.text.bind(response))
          ).toBe(200);

          return yield* Schema.decodeUnknownEffect(Result)(
            yield* Effect.promise(response.json.bind(response))
          );
        });

      const first = yield* read(mark, "original");
      expect(first).toMatchObject({
        accepted: false,
        applied: 1,
        cold: "hydrated",
      });
      yield* Effect.log("REPLICA_LOCAL_MS", first.lagMs);
      expect(yield* read(mark, `new-${probe}`)).toMatchObject({
        accepted: true,
        applied: 0,
      });
      expect(yield* read(mark, `new-${probe}`)).toMatchObject({
        accepted: false,
        applied: 0,
        cold: "visited",
      });
      timestamp = yield* Clock.currentTimeMillis;

      if (bin === "") {
        yield* fs.copyFile(file, updated);
        const db2 = new DatabaseSync(updated);
        db2.exec(
          "DELETE FROM tokens; INSERT INTO tokens VALUES('fixture','after',100)"
        );
        db2.close();
      } else {
        const next = yield* spawner.string(
          ChildProcess.make(path.join(bin, "restore"), [
            path.join(dir, "0000000000000002-0000000000000002.ltx"),
            updated,
            file,
            mark,
            "1",
          ])
        );

        expect(next.trim()).toBe(second);
      }

      expect(
        (yield* post("0000000000000001:0000000000000003", "original")).status
      ).toBe(409);
      const tail = yield* read(second, "after");
      expect(tail).toMatchObject({ accepted: false, applied: 1 });
      yield* Effect.log("REPLICA_DELTA_MS", tail.lagMs);
      expect(yield* read(mark, "original")).toMatchObject({
        accepted: true,
        applied: 0,
      });
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
      ]),
      Effect.scoped
    ),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
