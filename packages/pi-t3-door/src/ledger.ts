import { DatabaseSync } from "node:sqlite";

import { Schema } from "effect";
import { createMachine, transition } from "xstate";

import { outputs, replyAt, runFinal } from "./adapter.ts";
import type { OutboxItem, Snapshot } from "./adapter.ts";
import {
  DoorConfigSchema,
  InboundSchema,
  ReplySchema,
  maxStoredReplyBytes,
  replySizeError,
} from "./contract.ts";
import type { DoorConfig, Inbound, Reply } from "./contract.ts";
import { countersignLedger } from "./countersign-ledger.ts";
import { ledgerPath, privateDirectory, readPrivate } from "./host.ts";

const fromJson = <S extends Schema.Top>(
  schema: S & { readonly DecodingServices: never }
) => Schema.decodeUnknownSync(Schema.fromJsonString(schema));

const decodeConfig = fromJson(DoorConfigSchema);

const decodeInbound = fromJson(InboundSchema);

const decodeReply = fromJson(ReplySchema);

const decodeNoticeText = fromJson(Schema.String);

export const loadConfig = (path: string): DoorConfig => {
  const config = decodeConfig(readPrivate(path));

  if (!Number.isFinite(Date.parse(config.notBefore))) {
    throw new TypeError(
      "T3 door configuration requires a valid notBefore timestamp"
    );
  }

  privateDirectory(config.stateDir);

  return config;
};

const textOf = Schema.decodeUnknownSync(Schema.String);

const interrupted = JSON.stringify(ReplySchema.cases.Interrupted.make({}));

const tooLarge = JSON.stringify(ReplySchema.cases.TooLarge.make({}));

const healthMachine = createMachine({
  initial: "healthy",
  states: {
    down: { on: { CAUGHT_UP: { target: "healthy" } } },
    healthy: { on: { OVERDUE: { target: "down" } } },
  },
});

export const openLedger = (
  config: Pick<DoorConfig, "stateDir" | "threadId" | "piSessionId">
) => {
  const db = new DatabaseSync(ledgerPath(config.stateDir, "ledger.sqlite"), {
    timeout: 3000,
  });

  let owner: DatabaseSync | undefined;

  const release = (): void => {
    owner?.close();
    owner = undefined;
  };

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS door (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      thread TEXT NOT NULL,
      session TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      down INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inbox (
      seq INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      payload TEXT NOT NULL,
      since INTEGER NOT NULL,
      claimed INTEGER NOT NULL DEFAULT 0,
      ack TEXT,
      reply TEXT
    );
    CREATE TABLE IF NOT EXISTS outbox (
      seq INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      text TEXT NOT NULL,
      run TEXT,
      sent INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS reply_offer (
      id TEXT PRIMARY KEY,
      run TEXT NOT NULL,
      slot INTEGER NOT NULL,
      UNIQUE(run, slot)
    );
    CREATE TABLE IF NOT EXISTS reply_reconciled (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS anomaly (id TEXT PRIMARY KEY);
  `);
  db.prepare(
    "INSERT OR IGNORE INTO door(singleton, thread, session) VALUES (1, ?, ?)"
  ).run(config.threadId, config.piSessionId);
  const bound = db.prepare("SELECT thread, session FROM door").get();

  if (
    bound?.thread !== config.threadId ||
    bound.session !== config.piSessionId
  ) {
    db.close();
    throw new Error(
      "T3 door ledger belongs to a different thread or Pi session"
    );
  }

  const transaction = <A>(work: () => A): A => {
    db.exec("BEGIN IMMEDIATE");

    try {
      const result = work();
      db.exec("COMMIT");

      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const putNotice = (id: string, text: string): void => {
    const label = `[T3 Code: queued · ${id}]\n\n`;
    const encoded = JSON.stringify(`${label}${text}`);

    db.prepare("INSERT OR IGNORE INTO outbox(id, text) VALUES (?, ?)").run(
      id,
      Buffer.byteLength(encoded) > maxStoredReplyBytes + 2048
        ? JSON.stringify(`${label}${replySizeError}`)
        : encoded
    );
  };

  const reply = (id: string): Reply | undefined => {
    const row = db
      .prepare(
        "SELECT CASE WHEN length(CAST(reply AS BLOB)) > ? THEN ? ELSE reply END AS reply FROM inbox WHERE id = ?"
      )
      .get(maxStoredReplyBytes, tooLarge, id);

    return Schema.is(Schema.String)(row?.reply)
      ? decodeReply(row.reply)
      : undefined;
  };

  const readOriginal = (id: string): Inbound | undefined => {
    const row = db.prepare("SELECT payload FROM inbox WHERE id = ?").get(id);

    return row === undefined ? undefined : decodeInbound(textOf(row.payload));
  };

  return {
    acknowledge: (id: string, piId: string) =>
      db
        .prepare("UPDATE inbox SET ack = ? WHERE id = ? AND ack IS NULL")
        .run(piId, id),
    anomaly: (id: string): boolean =>
      Number(
        db.prepare("INSERT OR IGNORE INTO anomaly VALUES (?)").run(id).changes
      ) > 0,
    claim: (): Inbound | undefined =>
      transaction(() => {
        const row = db
          .prepare(
            "SELECT id, payload FROM inbox WHERE claimed = 0 AND ack IS NULL AND reply IS NULL ORDER BY seq LIMIT 1"
          )
          .get();

        if (row !== undefined) {
          db.prepare("UPDATE inbox SET claimed = 1 WHERE id = ?").run(
            textOf(row.id)
          );
        }

        return row === undefined
          ? undefined
          : decodeInbound(textOf(row.payload));
      }),
    close: () => {
      try {
        release();
      } finally {
        db.close();
      }
    },
    countersign: countersignLedger(db, readOriginal, transaction),
    finish: (id: string, result: Reply) => {
      const encoded = JSON.stringify(result);

      return db
        .prepare(
          "UPDATE inbox SET reply = ? WHERE id = ? AND ack IS NOT NULL AND reply IS NULL"
        )
        .run(
          Buffer.byteLength(encoded) > maxStoredReplyBytes ? tooLarge : encoded,
          id
        );
    },
    hasOffer: (runId: string): boolean =>
      db
        .prepare("SELECT 1 FROM reply_offer WHERE run = ? LIMIT 1")
        .get(runId) !== undefined ||
      db.prepare("SELECT 1 FROM outbox WHERE run = ? LIMIT 1").get(runId) !==
        undefined,
    health: (now: number): void => {
      transaction(() => {
        const state = db.prepare("SELECT down, generation FROM door").get();

        const queued = db
          .prepare(
            "SELECT since FROM inbox WHERE ack IS NULL AND reply IS NULL ORDER BY since LIMIT 1"
          )
          .get();

        const since = queued?.since;
        const generation = Number(state?.generation);

        const current = state?.down === 1 ? "down" : "healthy";
        const overdue = Schema.is(Schema.Int)(since) && now - since >= 60_000;

        if (!overdue && since !== undefined) {
          return;
        }

        const event = overdue ? "OVERDUE" : "CAUGHT_UP";

        const [nextState] = transition(
          healthMachine,
          healthMachine.resolveState({ value: current }),
          { type: event }
        );

        if (current === "healthy" && nextState.value === "down") {
          const next = generation + 1;
          db.prepare("UPDATE door SET down = 1, generation = ?").run(next);
          putNotice(
            `health:${next}:down`,
            "Switchboard bridge down: your message is queued, not delivered"
          );
        } else if (current === "down" && nextState.value === "healthy") {
          db.prepare("UPDATE door SET down = 0").run();
          putNotice(
            `health:${generation}:up`,
            "Switchboard bridge recovered: the local queue is clear"
          );
        }
      });
    },
    interrupt: (ids: readonly string[]): void => {
      transaction(() => {
        const cancel = db.prepare(
          "UPDATE inbox SET reply = ? WHERE id = ? AND reply IS NULL"
        );

        for (const id of ids) {
          cancel.run(interrupted, id);
        }
      });
    },
    isSettled: (id: string): boolean =>
      db
        .prepare("SELECT 1 FROM inbox WHERE id = ? AND reply IS NOT NULL")
        .get(id) !== undefined,
    needsAck: (id: string): boolean =>
      db.prepare("SELECT 1 FROM inbox WHERE id = ? AND ack IS NULL").get(id) !==
      undefined,
    offerReply: (id: string, runId: string, slot: number): void => {
      db.prepare("INSERT INTO reply_offer(id, run, slot) VALUES (?, ?, ?)").run(
        id,
        runId,
        slot
      );
    },
    original: readOriginal,
    own: (): void => {
      const lock = new DatabaseSync(
        ledgerPath(config.stateDir, "owner.sqlite"),
        { timeout: 0 }
      );

      try {
        lock.exec("BEGIN IMMEDIATE");
        owner = lock;
      } catch (error) {
        lock.close();
        throw new Error(
          "Could not acquire exclusive ownership of the T3 door",
          { cause: error }
        );
      }
    },
    prepareOutbox: (snapshot: Snapshot, runId: string): readonly OutboxItem[] =>
      transaction(() => {
        const prior = db
          .prepare(
            "SELECT id, text, run FROM outbox WHERE sent = 0 AND run IS NOT NULL"
          )
          .all();

        for (const row of prior) {
          const run = snapshot.runs.find(
            (candidate) => candidate.id === row.run
          );

          if (run === undefined || !runFinal(run.status)) {
            continue;
          }

          if (
            outputs(snapshot, run.id).some(
              (message) => message.text === decodeNoticeText(row.text)
            )
          ) {
            db.prepare("UPDATE outbox SET sent = 1 WHERE id = ?").run(
              row.id ?? null
            );
          } else {
            db.prepare("UPDATE outbox SET run = NULL WHERE id = ?").run(
              row.id ?? null
            );
          }
        }

        const answered = db
          .prepare(
            `SELECT inbox.id, inbox.payload,
              CASE WHEN length(CAST(inbox.reply AS BLOB)) > ? THEN ? ELSE inbox.reply END AS reply,
              reply_offer.slot FROM inbox
              LEFT JOIN reply_offer USING(id) LEFT JOIN reply_reconciled USING(id)
              WHERE inbox.reply IS NOT NULL AND reply_reconciled.id IS NULL ORDER BY inbox.seq`
          )
          .all(maxStoredReplyBytes, tooLarge);

        for (const row of answered) {
          const original = decodeInbound(textOf(row.payload));
          const result = decodeReply(textOf(row.reply));

          const run = snapshot.runs.find(
            (candidate) => candidate.id === original.runId
          );

          const complete =
            Schema.is(ReplySchema.cases.Complete)(result) &&
            result.text.length > 0;

          if (complete) {
            if (run === undefined || !runFinal(run.status)) {
              continue;
            }

            if (
              !(
                Schema.is(Schema.Int)(row.slot) &&
                replyAt(snapshot, run.id, row.slot)?.text === result.text
              )
            ) {
              putNotice(
                `delayed:${original.id}`,
                `[T3 Code: delayed Switchboard reply · msg ${original.id}]\n\n${result.text}`
              );
            }
          }

          db.prepare("INSERT INTO reply_reconciled(id) VALUES (?)").run(
            original.id
          );
        }

        const queued = db
          .prepare(
            "SELECT id, text FROM outbox WHERE sent = 0 AND run IS NULL ORDER BY seq"
          )
          .all();

        db.prepare(
          "UPDATE outbox SET run = ? WHERE sent = 0 AND run IS NULL"
        ).run(runId);

        return queued.map((row) => ({
          id: textOf(row.id),
          runId,
          text: decodeNoticeText(row.text),
        }));
      }),
    putNotice,
    queue: (message: Inbound): void => {
      if (message.threadId !== config.threadId) {
        throw new Error(
          "T3 door cannot queue a message from a different thread"
        );
      }

      const payload = JSON.stringify(message);

      transaction(() => {
        db.prepare(
          "INSERT OR IGNORE INTO inbox(id, payload, since) VALUES (?, ?, ?)"
        ).run(message.id, payload, Date.parse(message.createdAt));

        const prior = db
          .prepare("SELECT payload FROM inbox WHERE id = ?")
          .get(message.id);

        const recorded = decodeInbound(textOf(prior?.payload));

        if (
          recorded.text !== message.text ||
          recorded.createdAt !== message.createdAt ||
          recorded.threadId !== message.threadId ||
          recorded.runId !== message.runId ||
          recorded.senderThreadId !== message.senderThreadId ||
          recorded.kind !== message.kind
        ) {
          throw new Error(
            "T3 message identity was reused for different content"
          );
        }
      });
    },
    recover: () => {
      transaction(() => {
        db.prepare(
          "UPDATE inbox SET reply = ? WHERE ack IS NOT NULL AND reply IS NULL"
        ).run(interrupted);
        db.prepare(
          "UPDATE inbox SET claimed = 0 WHERE ack IS NULL AND reply IS NULL"
        ).run();
      });
    },
    release,
    reply,
    seen: (id: string): boolean =>
      db.prepare("SELECT 1 FROM inbox WHERE id = ?").get(id) !== undefined,
  };
};

export type Ledger = ReturnType<typeof openLedger>;
