import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Reasons, Verdicts } from "@rat-king/ratking-client/attend";
import type { Verdict } from "@rat-king/ratking-client/attend";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { journal } from "../src/t3-journal.ts";
import { mailRow, mailView } from "../src/t3-view.ts";

const SEAT = { name: "project/t3-01234567", thread: "mcp:seat-thread" };

const store = Effect.acquireRelease(
  Effect.sync(() => new DatabaseSync(":memory:")),
  (db) =>
    Effect.sync(() => {
      db.close();
    })
);

it.effect(
  "refuses a temporary database that silently stays in rollback mode",
  () =>
    Effect.gen(function* refused() {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync("")),
        (connection) =>
          Effect.sync(() => {
            connection.close();
          })
      );

      expect(yield* Effect.isFailure(journal(db).init)).toBe(true);
    }).pipe(Effect.scoped)
);

it.live.prop(
  "recovers a committed cursor from the WAL when the writer dies before close",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))
    ),
  ],
  ([seq]) =>
    Effect.gen(function* replayWal() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const file = path.join(
        yield* fs.makeTempDirectoryScoped(),
        "wake.sqlite"
      );

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const writer = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
    import { DatabaseSync } from "node:sqlite";
    import { Effect } from "effect";
    const { journal } = await import(process.argv[1]);
    const db = new DatabaseSync(process.argv[2]);
    const receipts = journal(db);
    Effect.runSync(receipts.init);
    Effect.runSync(receipts.checkpoint(process.argv[3], Number(process.argv[4])));
    process.kill(process.pid, "SIGKILL");
  `,
            new URL("../src/t3-journal.ts", import.meta.url).href,
            file,
            SEAT.name,
            String(seq),
          ],
          { stdin: "ignore" }
        )
      );

      const failure = yield* Effect.flip(writer.exitCode).pipe(
        Effect.timeout("10 seconds")
      );

      expect(failure.message).toContain("SIGKILL");
      expect(yield* fs.exists(`${file}-wal`)).toBe(true);

      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(file)),
        (connection) =>
          Effect.sync(() => {
            connection.close();
          })
      );

      const receipts = journal(db);
      yield* receipts.init;
      expect(yield* receipts.cursor(SEAT.name)).toBe(seq);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 } }
);

it.live.prop(
  "reopening a full-sync WAL preserves the cursor and first deadline without rewriting unchanged observations",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))
    ),
  ],
  ([seq]) =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const file = path.join(
        yield* fs.makeTempDirectoryScoped(),
        "wake.sqlite"
      );

      const open = Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(file)),
        (db) =>
          Effect.sync(() => {
            db.close();
          })
      );

      const row = {
        kind: "message",
        mailId: "held",
        quiet: false,
        reason: "digest",
        replyAll: [],
        role: "to" as const,
        sender: "sender",
        senderDid: "did:web:sender.example.invalid",
        seq,
        summary: "held",
        verdict: "Later" as const,
        window: seq,
      };

      yield* Effect.scoped(
        Effect.gen(function* persist() {
          const db = yield* open;
          const receipts = journal(db);
          yield* receipts.init;
          expect(db.prepare("PRAGMA journal_mode").get()).toEqual({
            journal_mode: "wal",
          });
          expect(db.prepare("PRAGMA synchronous").get()).toEqual({
            synchronous: 2,
          });
          yield* receipts.checkpoint(SEAT.name, seq - 1);
          yield* receipts.observe(SEAT.name, row, 10);
        })
      );
      const db = yield* open;
      const receipts = journal(db);
      yield* receipts.init;
      const changes = db.prepare("SELECT total_changes() AS count");
      const before = changes.get();
      yield* receipts.checkpoint(SEAT.name, 0);
      expect(yield* receipts.cursor(SEAT.name)).toBe(seq - 1);
      expect(yield* receipts.observe(SEAT.name, row, 100)).toEqual({
        dueAt: 10 + seq,
        seenAt: 10,
      });
      expect(changes.get()).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "an accepted message without a run keeps its receipt and verdict across observation and settlement",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))
    ),
  ],
  ([at]) =>
    Effect.gen(function* protectedReceipt() {
      const db = yield* store;
      const receipts = journal(db);
      yield* receipts.init;
      db.prepare(`INSERT INTO t3_mail (name, mail_id, seen_at, verdict, reason, accepted_at, message_id)
      VALUES (?, 'accepted', 0, 'Now', 'urgent', ?, 'original')`).run(
        SEAT.name,
        at
      );
      yield* receipts.observe(
        SEAT.name,
        {
          kind: "message",
          mailId: "accepted",
          quiet: true,
          reason: "changed",
          replyAll: [],
          role: "to",
          sender: "sender",
          senderDid: "did:web:sender.example.invalid",
          seq: 1,
          summary: "redelivery",
          verdict: "Next",
        },
        at + 1
      );
      yield* receipts.begin(
        SEAT.name,
        {
          activeRunId: null,
          checkedAt: at + 2,
          pendingRequestCount: 0,
          projectionSchema: 120,
          quietMs: 0,
          quietSince: 0,
          settledRun: "later",
          status: "completed",
        },
        ["accepted"],
        "marker"
      );
      yield* receipts.finish(
        SEAT.name,
        "later",
        {
          delivery: "started",
          messageId: "replacement",
          runId: "new",
          threadId: SEAT.thread,
        },
        at + 3
      );
      expect(yield* receipts.mail(SEAT.name)).toMatchObject([
        {
          acceptedAt: at,
          messageId: "original",
          reason: "urgent",
          runId: null,
          verdict: "Now",
        },
      ]);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "a nullable journal fixture repairs a missing verdict or reason without resetting the original observation",
  [Arbitrary.schema(Schema.Literals(["verdict", "reason"]))],
  ([missing]) =>
    Effect.gen(function* repair() {
      const db = yield* store;
      const receipts = journal(db);

      yield* receipts.init;
      db.exec(`CREATE TABLE nullable_mail AS SELECT * FROM t3_mail;
      DROP TABLE t3_mail;
      ALTER TABLE nullable_mail RENAME TO t3_mail;
      CREATE UNIQUE INDEX mail_key ON t3_mail(name, mail_id);`);
      db.prepare(
        `INSERT INTO t3_mail (name, mail_id, seen_at, verdict, reason) VALUES (?, 'held', 10, ?, ?)`
      ).run(
        SEAT.name,
        missing === "verdict" ? null : "Now",
        missing === "reason" ? null : "urgent"
      );
      yield* receipts.observe(
        SEAT.name,
        {
          kind: "message",
          mailId: "held",
          quiet: false,
          reason: "urgent",
          replyAll: [],
          role: "to",
          sender: "sender",
          senderDid: "did:web:sender.example.invalid",
          seq: 1,
          summary: "held",
          verdict: "Now",
        },
        20
      );
      expect(
        db.prepare("SELECT verdict, reason, seen_at FROM t3_mail").get()
      ).toEqual({ reason: "urgent", seen_at: 10, verdict: "Now" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);

const legacySchema = `CREATE TABLE deliveries (
  name TEXT NOT NULL, settle TEXT NOT NULL, attempted INTEGER NOT NULL,
  ids TEXT NOT NULL, checks TEXT NOT NULL, receipt TEXT,
  PRIMARY KEY(name, settle)
);
CREATE TABLE t3_seen (
  name TEXT NOT NULL, id TEXT NOT NULL, disposition TEXT NOT NULL, PRIMARY KEY(name, id)
);`;

const Legacy = Schema.Array(
  Schema.Struct({
    accepted: Schema.Boolean,
    messageId: Schema.Boolean,
    size: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 })),
  })
).check(Schema.isMaxLength(6));

it.effect.prop(
  "migration keeps every legacy row and backfills one accepted view row per acknowledged mail, idempotently",
  [Arbitrary.schema(Legacy)],
  ([legacy]) =>
    Effect.gen(function* migrate() {
      const db = yield* store;

      db.exec(legacySchema);

      const insert = db.prepare(
        "INSERT INTO deliveries VALUES (?, ?, ?, ?, '{}', ?)"
      );

      let next = 0;

      const accepted: { id: string; run: string; message?: string }[] = [];

      for (const [index, delivery] of legacy.entries()) {
        const first = next;

        next += delivery.size;

        const ids = Array.from(
          { length: delivery.size },
          (_, offset) => `mail-${first + offset + 1}`
        );

        const receipt = delivery.accepted
          ? {
              delivery: "started",
              runId: `run-${index}`,
              threadId: SEAT.thread,
            }
          : null;

        if (receipt !== null && delivery.messageId) {
          Object.assign(receipt, { messageId: `message-${index}` });
        }

        insert.run(
          SEAT.name,
          `settle-${index}`,
          1000 + index,
          JSON.stringify(ids),
          receipt === null ? null : JSON.stringify(receipt)
        );

        if (receipt !== null) {
          accepted.push(
            ...ids.map((id) =>
              delivery.messageId
                ? { id, message: `message-${index}`, run: `run-${index}` }
                : { id, run: `run-${index}` }
            )
          );
        }
      }

      const before = db.prepare("SELECT * FROM deliveries").all();

      const receipts = journal(db);

      yield* receipts.init;
      yield* receipts.init;

      expect(db.prepare("SELECT * FROM deliveries").all()).toEqual(before);

      const rows = yield* mailView({
        caller: Option.none(),
        now: 0,
        receipts,
        seat: SEAT,
      });

      expect(
        rows.map((row) => {
          const seen = { id: row.mailId, run: row.runId };

          if (row.messageId !== undefined) {
            Object.assign(seen, { message: row.messageId });
          }

          return seen;
        })
      ).toEqual(accepted);
      expect(rows.every((row) => row.verdict === "Now")).toBe(true);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 40 } }
);

const Mail = Schema.Struct({
  accept: Schema.Boolean,
  ask: Schema.Boolean,
  cc: Schema.Array(Schema.Literals(["ann", "bob", SEAT.name])).check(
    Schema.isMaxLength(3)
  ),
  copy: Schema.Boolean,
  dismiss: Schema.Boolean,
  label: Schema.Literals(["", "\u{1F3AA} Barnum", "Joel", "A\u202Eda\n"]),
  later: Schema.Boolean,
  quiet: Schema.Boolean,
});

const received = (
  index: number,
  spec: typeof Mail.Type
): Peeked["received"] => ({
  body: `body-${index}`,
  cc: spec.copy,
  ccNames: spec.cc,
  copy: spec.copy,
  did: "did:example:peer",
  from: "peer",
  id: `mail-${index}`,
  kind: spec.ask ? "ask" : "message",
  label: Option.liftPredicate(spec.label, (label) => label !== ""),
  quiet: spec.quiet,
  replyTo: Option.none(),
  summary: Option.some(`line one\nline\u202Etwo ${index}`),
  to: SEAT.name,
  verified: true,
});

const shownLabel = {
  "": undefined,
  "A\u202Eda\n": "Ada",
  Joel: undefined,
  "\u{1F3AA} Barnum": "\u{1F3AA} Barnum",
};

const dismissal = (spec: typeof Mail.Type) =>
  spec.dismiss && !spec.accept ? true : undefined;

const settleAs = (spec: typeof Mail.Type) =>
  dismissal(spec) === true ? "dismiss" : "observe";

const verdictFor = (spec: typeof Mail.Type): Verdict =>
  spec.later
    ? Verdicts.Later({
        reason: Reasons.intent({ facts: ["cc", "digest"] }),
        window: 60_000,
      })
    : Verdicts.Next({ reason: Reasons.intent({ facts: ["cc"] }) });

it.effect.prop(
  "the view lists pending, dismissed and accepted mail for its own seat only, with reply scopes and digest due times",
  [
    Arbitrary.schema(Schema.Array(Mail).check(Schema.isMaxLength(8))),
    Arbitrary.schema(Schema.Literals(["none", "self", "other"])),
  ],
  ([mails, who]) =>
    Effect.gen(function* view() {
      const db = yield* store;

      const receipts = journal(db);

      yield* receipts.init;

      for (const [index, spec] of mails.entries()) {
        const row = mailRow(
          received(index, spec),
          index,
          verdictFor(spec),
          SEAT.name
        );

        yield* receipts[settleAs(spec)](SEAT.name, row, 0);
      }

      const accepted = mails.flatMap((spec, index) =>
        spec.accept ? [`mail-${index}`] : []
      );

      if (accepted.length > 0) {
        const checks = {
          activeRunId: null,
          checkedAt: 10,
          pendingRequestCount: 0,
          projectionSchema: 120,
          quietMs: 0,
          quietSince: 0,
          settledRun: "settled",
          status: "completed",
        };

        yield* receipts.begin(SEAT.name, checks, accepted, "marker");
        yield* receipts.finish(
          SEAT.name,
          "settled",
          {
            delivery: "started",
            messageId: "message-1",
            runId: "run-1",
            threadId: SEAT.thread,
          },
          20
        );
      }

      const caller = {
        none: Option.none<string>(),
        other: Option.some("mcp:other-thread"),
        self: Option.some(SEAT.thread),
      }[who];

      const early = yield* Effect.result(
        mailView({ caller, now: 30_000, receipts, seat: SEAT })
      );

      if (who === "other") {
        expect(Result.isFailure(early)).toBe(true);

        return;
      }

      const rows = Result.getOrThrow(early);

      const late = yield* mailView({
        caller,
        now: 60_000,
        receipts,
        seat: SEAT,
      });

      expect(rows.map(({ mailId }) => mailId)).toEqual(
        mails.map((_, index) => `mail-${index}`)
      );

      expect(rows.map(({ senderLabel }) => senderLabel)).toEqual(
        mails.map(({ label }) => shownLabel[label])
      );

      for (const [index, spec] of mails.entries()) {
        const row = rows[index];

        const others = [...new Set(["peer", SEAT.name, ...spec.cc])].filter(
          (name) => name !== SEAT.name
        );

        expect(row).toMatchObject({
          quiet: spec.quiet,
          role: spec.copy ? "copy" : "to",
          seenAt: "1970-01-01T00:00:00.000Z",
          sender: "peer",
          summary: `line one line two ${index}`,
          threadId: SEAT.thread,
          verdict: spec.later ? "Later" : "Next",
        });
        expect(row?.replyScope).toEqual([
          { scope: "sender", to: ["peer"] },
          ...(others.length > 1 ? [{ scope: "all", to: others }] : []),
        ]);
        expect(row?.dismissed).toBe(dismissal(spec));
        expect(row?.ask).toBe(spec.ask ? "open" : undefined);
        expect(row?.digestDueAt).toBe(
          spec.later ? "1970-01-01T00:01:00.000Z" : undefined
        );
        expect(late[index]?.verdict).toBe("Next");
        expect(late[index]?.digestDueAt).toBeUndefined();
        expect([row?.runId, row?.messageId, row?.acceptedAt]).toEqual(
          spec.accept
            ? ["run-1", "message-1", "1970-01-01T00:00:00.020Z"]
            : [undefined, undefined, undefined]
        );
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 60 } }
);

const heldRow = {
  kind: "message",
  mailId: "held",
  quiet: false,
  reason: "to",
  replyAll: [],
  role: "to" as const,
  sender: "peer",
  senderDid: "did:web:sender.example.invalid",
  seq: 1,
  summary: "held",
  verdict: "Now" as const,
};

const release37 = `CREATE TABLE t3_seen (
  name TEXT NOT NULL, id TEXT NOT NULL, disposition TEXT NOT NULL, PRIMARY KEY(name, id)
);
CREATE TABLE t3_mail (
  name TEXT NOT NULL, mail_id TEXT NOT NULL, seq INTEGER, seen_at INTEGER NOT NULL,
  sender TEXT, role TEXT, quiet INTEGER, verdict TEXT NOT NULL, reason TEXT NOT NULL,
  digest_due_at INTEGER, summary TEXT, kind TEXT, ask_expires_at TEXT, reply_all TEXT,
  run_id TEXT, message_id TEXT, accepted_at INTEGER,
  PRIMARY KEY(name, mail_id)
);`;

const release37Insert = `INSERT INTO t3_mail (name, mail_id, seq, seen_at, sender, role, quiet, verdict, reason,
  digest_due_at, summary, kind, ask_expires_at, reply_all)
  VALUES (?, ?, 1, 10, ?, 'to', 0, 'Now', 'to', NULL, 'held', 'message', NULL, '[]')`;

it.effect(
  "a journal from release 37 gains labels only for mail read again, never for delivered mail or another sender",
  () =>
    Effect.gen(function* upgrade() {
      const db = yield* store;
      const receipts = journal(db);

      const labels = receipts
        .mail(SEAT.name)
        .pipe(
          Effect.map((rows) =>
            Object.fromEntries(
              rows.map(({ mailId, senderLabel }) => [mailId, senderLabel])
            )
          )
        );

      db.exec(release37);

      const insert = db.prepare(release37Insert);

      for (const id of ["held", "delivered", "other"]) {
        insert.run(SEAT.name, id, id === "other" ? "someone" : "peer");
      }

      db.exec(
        "UPDATE t3_mail SET accepted_at = 20 WHERE mail_id = 'delivered'"
      );

      const none = { delivered: null, held: null, other: null };

      expect(yield* labels).toEqual(none);
      yield* receipts.init;
      yield* receipts.init;
      expect(yield* labels).toEqual(none);

      for (const mailId of ["held", "delivered", "other"]) {
        yield* receipts.observe(
          SEAT.name,
          { ...heldRow, mailId, senderLabel: "Barnum" },
          30
        );
      }

      expect(yield* labels).toEqual({ ...none, held: "Barnum" });

      yield* receipts.observe(
        SEAT.name,
        { ...heldRow, senderLabel: "Changed" },
        40
      );
      yield* receipts.observe(SEAT.name, heldRow, 50);
      expect(yield* labels).toEqual({ ...none, held: "Barnum" });

      insert.run(SEAT.name, "rolled-back", "peer");
      expect(yield* labels).toEqual({
        ...none,
        held: "Barnum",
        "rolled-back": null,
      });
    }).pipe(Effect.scoped)
);

it.effect(
  "the journal says who an id was shown for: by name for rows from release 37, by DID for new ones, as somebody unknown when no sender was kept, and not at all for ids it never had",
  () =>
    Effect.gen(function* holders() {
      const db = yield* store;
      const receipts = journal(db);
      db.exec(release37);
      const insert = db.prepare(release37Insert);
      insert.run(SEAT.name, "old", "peer");
      insert.run(SEAT.name, "unnamed", null);
      yield* receipts.init;
      yield* receipts.observe(SEAT.name, { ...heldRow, mailId: "new" }, 30);

      const holder = (id: string) => receipts.keptFrom(SEAT.name, id);

      expect(yield* holder("old")).toEqual({ name: "peer" });
      expect(yield* holder("new")).toEqual({
        did: heldRow.senderDid,
        name: "peer",
      });
      yield* receipts.quarantine(SEAT.name, "quarantined");
      expect(yield* holder("unnamed")).toEqual({});
      expect(yield* holder("quarantined")).toEqual({});
      expect(yield* holder("never")).toBeUndefined();
      expect(
        yield* receipts.keptFrom("project/t3-76543210", "new")
      ).toBeUndefined();
    }).pipe(Effect.scoped)
);
