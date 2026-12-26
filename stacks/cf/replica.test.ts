import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Config, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { pairing, pendingKey } from "../../apps/mailbox/src/replica.ts";
import {
  exerciseModel,
  History,
} from "../../apps/mailbox/test/fixtures/replica-model.ts";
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
  {
    history: History,
    probe: Schema.NonEmptyString,
  },
  ({ history, probe }) =>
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
          "CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti)); CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL); INSERT INTO tokens VALUES('fixture','original',4000000000)"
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

      const closed = yield* Effect.promise(fetch.bind(globalThis, origin, {}));
      expect(closed.status).toBe(503);

      const version = yield* Effect.promise(
        fetch.bind(globalThis, `${origin}/.well-known/rat-king/version`, {})
      );

      expect(yield* Effect.promise(version.json.bind(version))).toMatchObject({
        version: "local",
      });
      const good = "did:web:cfpreview-good.test.invalid";
      const other = "did:web:cfpreview-other.test.invalid";

      const poison =
        "pending/AUTH_TOKENS:did:web:cfpreview-bad.test.invalid/broken/seed";

      const entries = Object.fromEntries(
        [good, other].map((name) => {
          const id = { binding: "AUTH_TOKENS", name } as const;
          const { body, head } = exportCell(id, mark, file);

          return [
            pendingKey({ ...id, previous: null, watermark: mark }),
            JSON.stringify({ body, digest: head.digest, sampled }),
          ];
        })
      );

      const cron = yield* Effect.promise(
        fetch.bind(globalThis, `${origin}/cron`, {
          body: JSON.stringify({
            name: good,
            objects: { [poison]: probe, ...entries },
            probe: other,
          }),
          method: "POST",
        })
      );

      const passed = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          contract: Schema.Struct({
            opening: Schema.String,
            published: Schema.String,
            repeated: Schema.Boolean,
          }),
          pending: Schema.Int,
          poison: Schema.Array(Schema.String),
          receipts: Schema.Array(Schema.Boolean),
        })
      )(yield* Effect.promise(cron.json.bind(cron)));

      expect(
        pairing(passed.contract.published, yield* Clock.currentTimeMillis)
      ).toBe("paired");
      expect(passed).toMatchObject({
        contract: { opening: "contract", repeated: true },
        pending: 0,
        poison: [poison.replace("pending/", "poison/")],
        receipts: [false, false],
      });
      yield* exerciseModel(
        origin,
        "did:web:cfpreview-model.test.invalid",
        history
      );
      const cell = { binding: "AUTH_TOKENS", name: service.did } as const;

      const updated = path.join(dir, "updated.sqlite");
      let timestamp = yield* Clock.currentTimeMillis;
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

          const prior = watermark === second ? mark : second;

          const objects = {
            [pendingKey({
              ...cell,
              previous: watermark === mark ? null : prior,
              watermark,
            })]: JSON.stringify({
              body,
              digest: head.digest,
              sampled: timestamp,
            }),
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

      const classes = yield* Effect.promise(
        fetch.bind(globalThis, `${origin}/classes`, {
          body: JSON.stringify({ name: host.did, objects: {}, probe }),
          method: "POST",
        })
      );

      expect(classes.status).toBe(200);
      expect(yield* Effect.promise(classes.text.bind(classes))).toBe(
        "[true,true,true,true]"
      );
      timestamp = yield* Clock.currentTimeMillis;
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

      if (bin === "") {
        yield* fs.copyFile(file, updated);
        const db2 = new DatabaseSync(updated);
        db2.exec(
          "DELETE FROM tokens; INSERT INTO tokens VALUES('fixture','after',4000000000)"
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

        for (const [input, cursor, epoch] of [
          [updated, mark, "1"],
          [file, second, "1"],
          [file, mark, "2"],
        ] as const) {
          const code = yield* spawner.exitCode(
            ChildProcess.make(
              path.join(bin, "restore"),
              [
                path.join(dir, "0000000000000002-0000000000000002.ltx"),
                path.join(dir, "refused.sqlite"),
                input,
                cursor,
                epoch,
              ],
              { stderr: "ignore" }
            )
          );

          expect(code).not.toBe(0);
        }
      }

      expect(
        (yield* post("0000000000000001:0000000000000003", "original")).status
      ).toBe(409);
      timestamp = yield* Clock.currentTimeMillis;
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
