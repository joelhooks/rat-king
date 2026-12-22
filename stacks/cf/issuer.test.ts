import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { issuerStore } from "../../apps/mailbox/src/issuer-store.ts";
import {
  maxBytes,
  omitted,
  Part,
  partKey,
  pendingKey,
  Snapshot,
  tables,
} from "../../apps/mailbox/src/replica.ts";
import type { Sql } from "../../apps/mailbox/src/sqlite.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { exportCell } from "./export.ts";
import { locate, using } from "./local-cell.ts";
import { beacon, harness, mark, standin } from "./standin.ts";

const cell = { binding: "ISSUER", name: "issuer" } as const;

const issuerImage = (
  file: string,
  names: number,
  text: string,
  lookups: number
) => {
  const db = new DatabaseSync(file);

  const sql: Sql = {
    exec: (query, ...values) => db.prepare(query).all(...values),
    transaction: (operation) => operation(),
  };

  try {
    issuerStore(sql);
    db.exec("BEGIN");

    for (let n = 1; n <= names; n += 1) {
      const did = `did:web:cfpreview-n${n}.test.invalid`;
      sql.exec("INSERT INTO names VALUES(?,?,'','',?)", `n${n}`, did, text);
      sql.exec("INSERT INTO issuer_documents VALUES(?,?)", did, text);
    }

    for (let n = 1; n <= lookups; n += 1) {
      const id = `correlation-${n}`;
      sql.exec("INSERT INTO scan_reads VALUES(?,1,1)", id);
      sql.exec(
        "INSERT INTO peer_lookup_windows(correlation_id,service_did,expires_at,issuer_commit) VALUES(?,'service',1,'commit')",
        id
      );
      sql.exec(
        "INSERT INTO peer_lookup_receipts(correlation_id,kind,completed_at,receipt) VALUES(?,'freshProbe',1,'{}')",
        id
      );
      sql.exec(
        "INSERT INTO peer_lookup_slots(correlation_id,kind,reserved_at) VALUES(?,'freshProbe',1)",
        id
      );
    }

    sql.exec("DELETE FROM peer_lookup_slots WHERE reservation_id=?", lookups);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
};

const rows = (file: string, names: readonly string[]) =>
  using(file, (db) =>
    Object.fromEntries(
      names.map((name) => [
        name,
        textDigest(
          JSON.stringify(
            db.prepare(`SELECT rowid AS rowid,* FROM ${name} ORDER BY 1`).all()
          )
        ),
      ])
    )
  );

it.live.prop(
  "an issuer copy carries no lookup or rate rows, however many reservations were made and pruned",
  { lookups: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })) },
  ({ lookups }) =>
    Effect.gen(function* leftOut() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const plain = path.join(dir, "plain");
      const busy = path.join(dir, "busy");
      issuerImage(plain, 2, "same", 0);
      issuerImage(busy, 2, "same", lookups);
      expect(exportCell(cell, mark(1), busy)).toEqual(
        exportCell(cell, mark(1), plain)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 } }
);

const kinds = ["small", "large", "missing", "corrupt", "replayed"] as const;

const Store = Schema.Record(Schema.String, Schema.String);

it.live.prop(
  "a twelve megabyte issuer applies all at once, waits for a part that has not arrived, refuses a changed part, and ignores a repeat whose parts are gone",
  {
    start: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 })),
    stride: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 })),
  },
  ({ start, stride }) =>
    Effect.gen(function* applied() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const storage = yield* fs.makeTempDirectoryScoped();
      const host = yield* makeIdentity("did:web:cfpreview-host.test.invalid");

      const service = yield* makeIdentity(
        "did:web:cfpreview-service.test.invalid"
      );

      const origin = yield* serveLocal(
        { hosted: host, readers: [], service },
        JSON.stringify([document(host), document(service)]),
        "replica",
        storage
      );

      let store: typeof Store.Type = {};

      const pass = Effect.fn("Test.pass")(function* pass(
        added: typeof Store.Type
      ) {
        const response = yield* Effect.promise(
          fetch.bind(globalThis, `${origin}/drill`, {
            body: JSON.stringify({
              name: host.did,
              objects: { ...store, ...added },
              probe: "",
            }),
            headers: { connection: "close" },
            method: "POST",
          })
        );

        store = yield* Schema.decodeUnknownEffect(Store)(
          yield* Effect.promise(response.json.bind(response))
        );
      });

      const held = (prefix: string) =>
        Object.keys(store).filter((key) => key.startsWith(prefix));

      const all = [...tables.ISSUER, ...omitted.ISSUER];

      const seed = Effect.fn("Test.seed")(function* seed(
        n: number,
        large: boolean
      ) {
        const file = path.join(dir, String(n));
        issuerImage(file, large ? 600 : n, "ж".repeat(5000), 0);
        const { body, head, parts } = exportCell(cell, mark(n), file);
        expect(parts.length).toBe(large ? 4 : 0);

        return {
          expected: rows(file, all),
          manifest: {
            [pendingKey({ ...cell, previous: null, watermark: mark(n) })]:
              JSON.stringify({
                body,
                digest: head.digest,
                sampled: yield* Clock.currentTimeMillis,
              }),
          },
          parts: Object.fromEntries(
            parts.map((part) => [
              partKey({ ...cell, watermark: mark(n) }, part.digest),
              part.body,
            ])
          ),
        };
      });

      let current = yield* seed(1, false);
      yield* pass(current.manifest);
      const file = yield* locate(storage, cell);
      expect(rows(file, all)).toEqual(current.expected);

      for (const index of kinds.keys()) {
        const kind = kinds[(start + index * stride) % kinds.length] ?? "small";
        const next = yield* seed(index + 2, kind !== "small");
        const [first = [""], ...others] = Object.entries(next.parts);
        const rest = Object.fromEntries(others);

        if (kind === "missing") {
          yield* pass({ ...next.manifest, ...rest });
          expect(held("pending/"), kind).toEqual(Object.keys(next.manifest));
          expect(rows(file, all), kind).toEqual(current.expected);
        }

        if (kind === "corrupt") {
          yield* pass({
            ...next.manifest,
            ...rest,
            [first[0] ?? ""]: '{"names":[]}',
          });
          expect(held("pending/"), kind).toEqual([]);
          expect(held("poison/"), kind).toHaveLength(1);
          expect(rows(file, all), kind).toEqual(current.expected);
          store = {};
        } else {
          yield* pass({ ...next.manifest, ...next.parts });
          current = next;
        }

        if (kind === "replayed") {
          yield* pass(next.manifest);
        }

        expect([...held("pending/"), ...held("parts/")], kind).toEqual([]);
        expect(rows(file, all), kind).toEqual(current.expected);
      }
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
      ]),
      Effect.scoped
    ),
  { arbitrary: { runs: 3 }, timeout: 120_000 }
);

it.live.prop(
  "a relay stopped while uploading an issuer in parts sends the manifest only after every part, and finishes the same copy when it runs again",
  { phase: Schema.Literals(["part", "object", "published"]) },
  ({ phase }) =>
    Effect.gen(function* interrupted() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const dir = yield* fs.makeTempDirectoryScoped();

      for (const binary of ["rclone", "replica-restore"]) {
        yield* fs.writeFileString(path.join(dir, binary), standin, {
          mode: 0o700,
        });
      }

      const scope = "Issuer:issuer";
      const inventory = path.join(dir, "inventory");
      yield* fs.writeFileString(
        inventory,
        JSON.stringify([{ ...cell, scope }])
      );
      const target = path.join(root, "target:rat-king-replica-snapshots");
      yield* fs.makeDirectory(target);
      yield* fs.writeFileString(
        path.join(target, "contract"),
        beacon(yield* Clock.currentTimeMillis)
      );
      yield* fs.makeDirectory(
        path.join(root, `source:faux-cells/cells/${scope}/ltx`),
        { recursive: true }
      );

      const run = (interrupt: string) =>
        spawner.exitCode(
          ChildProcess.make(
            process.execPath,
            ["--input-type=module", "-e", harness, "feed", "seed"],
            {
              cwd: import.meta.dirname,
              env: {
                INTERRUPT: interrupt,
                ISSUER: "12",
                PATH: `${dir}:${process.env.PATH}`,
                REPLICA_FEED_APPROVED: "true",
                REPLICA_INVENTORY: inventory,
                REPLICA_SCRATCH: root,
              },
              stderr: "inherit",
              stdin: Stream.empty,
              stdout: "ignore",
            }
          )
        );

      const uploaded = Effect.fn("Test.uploaded")(function* uploaded(
        folder: string
      ) {
        const at = path.join(target, folder);

        return (yield* fs.exists(at)) ? yield* fs.readDirectory(at) : [];
      });

      const parts = path.dirname(partKey({ ...cell, watermark: mark(1) }, "x"));

      const pending = pendingKey({
        ...cell,
        previous: null,
        watermark: mark(1),
      });

      expect(yield* run(phase)).toBe(77);

      if (phase === "part") {
        expect(yield* uploaded(parts)).toHaveLength(1);
        expect(yield* uploaded(path.dirname(pending))).toEqual([]);
      }

      expect(yield* run("")).toBe(0);

      const { body } = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ body: Schema.String }))
      )(yield* fs.readFileString(path.join(target, pending)));

      const manifest = yield* Schema.decodeEffect(
        Schema.fromJsonString(Snapshot)
      )(body);

      expect((yield* uploaded(parts)).toSorted()).toEqual(
        manifest.parts?.toSorted()
      );

      const ids = [];

      for (const digest of manifest.parts ?? []) {
        const text = yield* fs.readFileString(path.join(target, parts, digest));
        const { names = [] } = yield* Schema.decodeEffect(Part)(text);
        expect(textDigest(text)).toBe(digest);
        expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
          maxBytes
        );
        ids.push(...names.map(([rowid]) => rowid));
      }

      expect(ids).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "an issuer copy that cannot fit is refused whole, and only a full copy may travel in parts",
  { delta: Schema.Boolean },
  ({ delta }) =>
    Effect.gen(function* oversize() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "large");
      const base = path.join(dir, "base");
      issuerImage(file, delta ? 300 : 1000, "x".repeat(10_000), 0);
      issuerImage(base, 1, "x", 0);
      expect(() =>
        exportCell(
          cell,
          mark(2),
          file,
          delta ? { file: base, watermark: mark(1) } : undefined
        )
      ).toThrow(expect.objectContaining({ reason: "Oversize snapshot" }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);
