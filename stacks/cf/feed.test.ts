import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { pendingKey, tables } from "../../apps/mailbox/src/replica.ts";
import { Inventory } from "./feed.ts";

const standin = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const root=process.env.REPLICA_SCRATCH;
if(path.basename(process.argv[1])==='rclone'){
 const [op,src,dst]=process.argv.slice(4);
 const map=p=>path.isAbsolute(p)?p:path.join(root,p);
 fs.mkdirSync(path.dirname(map(dst)),{recursive:true});
 fs.cpSync(map(src),map(dst),{recursive:op==='copy'});
}else{
 const [source,out,base,previous]=process.argv.slice(2);
 const n=base?Number(path.basename(source).slice(0,16)):Number(process.env.SEED_MARK||1);
 if(base && Number(previous.split(':')[1])+1!==n)process.exit(2);
 const db=new DatabaseSync(out);
 if(process.env.MAILBOX){
 for(const table of ${JSON.stringify(tables.MAILBOX)}){
 db.exec(table==='traffic'?'CREATE TABLE traffic(seq INTEGER PRIMARY KEY AUTOINCREMENT)':'CREATE TABLE '+table+'(key TEXT PRIMARY KEY,value TEXT)');}
 db.prepare("INSERT INTO metadata VALUES('recipient',?)").run(process.env.MAILBOX);db.close();
 }else{
 db.exec('CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti))');
 db.prepare('INSERT INTO tokens VALUES(?,?,?)').run('sample',String(n),100);db.close();}
 console.log('0000000000000001:'+String(n).padStart(16,'0'));
}`;

const harness = `import {runFeed} from './feed.ts';
import {Effect} from 'effect';
import {NodeServices} from '@effect/platform-node';
await Effect.runPromise(runFeed(step=>Effect.sync(()=>{if(step===process.env.INTERRUPT)process.exit(77);})).pipe(Effect.scoped,Effect.provide(NodeServices.layer)));`;

const stamp = (n: number, suffix: number) =>
  String(1_800_000_000_000_000_000n + BigInt(n + suffix));

const mark = (n: number) => `0000000000000001:${String(n).padStart(16, "0")}`;

const object = (n: number) =>
  `${String(n).padStart(16, "0")}-${String(n).padStart(16, "0")}.ltx`;

const cell = {
  binding: "AUTH_TOKENS",
  name: "did:web:cfpreview-service.test.invalid",
  scope: "AuthTokens:abc",
} as const;

it.prop(
  "the relay refuses an inventory containing a prunable issuer before processing any cells",
  { position: Schema.Boolean },
  ({ position }) => {
    const issuer = {
      binding: "ISSUER",
      name: "issuer",
      scope: "Issuer:issuer",
    };

    expect(
      Schema.is(Inventory)(position ? [cell, issuer] : [issuer, cell])
    ).toBe(false);
  }
);

const phases = [
  "image",
  "journal",
  "pointer",
  "object",
  "published",
  "cleanup",
  "cursor",
];

it.live.prop(
  "every interrupted relay boundary recovers before a different window and cursor replay, and a lost or skipped object rebuilds from the whole chain or stops",
  { suffix: Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 1 })) },
  ({ suffix }) =>
    Effect.gen(function* crashes() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      for (const binary of ["rclone", "replica-restore"]) {
        yield* fs.writeFileString(path.join(dir, binary), standin, {
          mode: 0o700,
        });
      }

      const inventory = path.join(dir, "inventory");
      yield* fs.writeFileString(inventory, JSON.stringify([cell]));

      const line = (n: number) =>
        JSON.stringify(
          {
            directory: `/buckets/faux-cells/cells/${cell.scope}/ltx/e1/0000`,
            eventNotification: { newEntry: { name: object(n) } },
            tsNs: stamp(n, suffix),
          },
          null,
          n % 2 === 0 ? 2 : 0
        );

      for (const phase of phases) {
        const root = path.join(dir, phase);
        const target = path.join(root, "target:rat-king-replica-snapshots");

        const source = path.join(
          root,
          `source:faux-cells/cells/${cell.scope}/ltx/e1/0000`
        );

        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.makeDirectory(source, { recursive: true });

        for (const n of [2, 3]) {
          yield* fs.writeFileString(path.join(source, object(n)), "fixture");
        }

        const run = (
          mode: string,
          steps: number[],
          interrupt = "",
          mailbox = "",
          discard = false,
          whole = mode === "reseed" ? 2 : 1
        ) =>
          spawner.exitCode(
            ChildProcess.make(
              process.execPath,
              ["--input-type=module", "-e", harness, "feed", mode],
              {
                cwd: import.meta.dirname,
                env: {
                  INTERRUPT: interrupt,
                  MAILBOX: mailbox,
                  PATH: `${dir}:${process.env.PATH}`,
                  REPLICA_DISCARD_APPROVED: String(discard),
                  REPLICA_FEED_APPROVED: "true",
                  REPLICA_INVENTORY: inventory,
                  REPLICA_SCRATCH: root,
                  SEED_MARK: String(whole),
                },
                stderr: "inherit",
                stdin: Stream.succeed(
                  new TextEncoder().encode(steps.map(line).join("\n"))
                ),
                stdout: "ignore",
              }
            )
          );

        expect(yield* run("seed", [])).toBe(0);
        expect(yield* run("tail", [2], phase), phase).toBe(77);
        expect(yield* run("tail", [2, 3, 3]), phase).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "resume-ns"))).toBe(
          stamp(3, suffix)
        );

        const expected = [
          pendingKey({ ...cell, previous: null, watermark: mark(1) }),
          pendingKey({
            ...cell,
            previous: phase === "image" ? mark(1) : mark(2),
            watermark: mark(3),
          }),
        ];

        if (phase !== "image") {
          expected.push(
            pendingKey({ ...cell, previous: mark(1), watermark: mark(2) })
          );
        }

        const keys = (yield* fs.readDirectory(target, {
          recursive: true,
        })).filter(
          (key) => key.startsWith("pending/") && key.split("/").length === 4
        );

        expect(keys.toSorted()).toEqual(expected.toSorted());

        const before = keys.length;

        for (const behind of [1, 4]) {
          expect(yield* run("tail", [5], "", "", false, behind)).toBe(1);
          expect(yield* fs.readFileString(path.join(root, "resume-ns"))).toBe(
            stamp(3, suffix)
          );
        }

        expect(yield* run("tail", [5, 4], "", "", false, 6)).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "resume-ns"))).toBe(
          stamp(4, suffix)
        );

        const rebuilt = (yield* fs.readDirectory(target, {
          recursive: true,
        })).filter(
          (key) => key.startsWith("pending/") && key.split("/").length === 4
        );

        expect(rebuilt.length).toBe(before + 1);
        expect(rebuilt).toContain(
          pendingKey({ ...cell, previous: mark(3), watermark: mark(6) })
        );

        if (phase === "cursor") {
          const mailbox = {
            binding: "MAILBOX",
            name: "did:web:cfpreview-reseed.test.invalid",
            scope: "Mailbox:abc",
          } as const;

          yield* fs.writeFileString(inventory, JSON.stringify([mailbox]));
          yield* fs.makeDirectory(
            path.join(root, "source:faux-cells/cells/Mailbox:abc/ltx"),
            { recursive: true }
          );
          expect(yield* run("seed", [], "", mailbox.name)).toBe(0);
          const cold = path.join(target, "cold", mailbox.name);
          const baseline = yield* fs.readFileString(cold);
          expect(yield* run("reseed", [], "pointer", mailbox.name)).toBe(1);
          expect(yield* run("reseed", [], "pointer", mailbox.name, true)).toBe(
            77
          );
          expect(yield* run("seed", [], "", mailbox.name)).toBe(1);
          expect(yield* run("seed", [], "", mailbox.name, true)).toBe(0);

          const key = pendingKey({
            ...mailbox,
            previous: null,
            watermark: mark(2),
          });

          const envelope = yield* fs.readFileString(path.join(target, key));
          expect(envelope).toContain(
            JSON.stringify('"previous":null').slice(1, -1)
          );
          expect(yield* fs.readFileString(cold)).toBe(baseline);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1 }, timeout: 120_000 }
);
