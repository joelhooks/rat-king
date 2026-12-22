import { seal, suite } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, Deferred, Effect, Schema } from "effect";

import type { LoopJournal } from "./agent-journal.ts";
import type { LoopKeys } from "./agent-keys.ts";
import type { LoopMailbox } from "./mailbox-loop.ts";
import { HarnessFailure } from "./port.ts";

export interface LimitBindings {
  readonly AGENT_DAILY_REQUESTS?: string;
  readonly AGENT_NOTICE_DESK?: string;
  readonly AGENT_THREAD_ANSWERS?: string;
  readonly AGENT_THREAD_WINDOW_MS?: string;
  readonly AGENT_UNSETTLED_MS?: string;
}

const positive = (value: string | undefined) =>
  value !== undefined &&
  /^[1-9]\d*$/u.test(value) &&
  Number.isSafeInteger(Number(value))
    ? Number(value)
    : 0;

export const unsettledThreshold = (env: LimitBindings) =>
  positive(env.AGENT_UNSETTLED_MS ?? "900000");

export const limitsFor = (env: LimitBindings) => {
  const requestCap = positive(env.AGENT_DAILY_REQUESTS);
  const answers = positive(env.AGENT_THREAD_ANSWERS ?? "3");
  const windowMs = positive(env.AGENT_THREAD_WINDOW_MS ?? "600000");
  const desk = env.AGENT_NOTICE_DESK;

  if (
    !requestCap ||
    !unsettledThreshold(env) ||
    !answers ||
    !windowMs ||
    windowMs > 86_400_000 ||
    desk === undefined ||
    !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u.test(desk)
  ) {
    return null;
  }

  return { answers, desk, requestCap, windowMs };
};

const dayMs = 86_400_000;

const clock = () => Effect.runSync(Clock.currentTimeMillis);

const Kind = Schema.Literals(["quota", "thread", "paused", "gateway"]);

const Notice = Schema.Struct({
  envelope: Schema.NullOr(Schema.String),
  id: Schema.String,
  kind: Kind,
});

const Wire = Schema.fromJsonString(Defs.EncryptedEnvelope);

const reasons = {
  gateway:
    "The model gateway is unavailable or the answer was interrupted. Mail is held for retry. After six failures the agent pauses; send a new message after recovery to resume.",
  paused:
    "Six drains failed. Mail is held. The next wake resumes processing; send a new message to wake this agent.",
  quota:
    "Model request limit reached for today. Mail is held until the next UTC day.",
  thread:
    "Thread reply limit reached. That thread is held until its reply window opens.",
};

export const retryDelay = (failures: number) =>
  Math.min(3_600_000, 65_000 * 3 ** Math.max(0, failures - 1));

export const pauseAfter = 6;

interface LimitSql {
  readonly exec: (
    query: string,
    ...values: (string | number)[]
  ) => Iterable<
    Record<string, string | number | bigint | null | ArrayBuffer | Uint8Array>
  >;
}

export const createLimitTables = (sql: LimitSql) => {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS agent_usage (day INTEGER PRIMARY KEY, requests INTEGER NOT NULL)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS agent_threads (request TEXT PRIMARY KEY, reply TEXT UNIQUE NOT NULL, root TEXT NOT NULL, started INTEGER NOT NULL)"
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS agent_thread_window ON agent_threads(root,started)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS agent_notices (id TEXT PRIMARY KEY, kind TEXT NOT NULL, envelope TEXT)"
  );

  sql.exec(
    "CREATE TABLE IF NOT EXISTS agent_episodes (id INTEGER PRIMARY KEY AUTOINCREMENT,root TEXT UNIQUE NOT NULL,clean INTEGER NOT NULL)"
  );
};

export const hostedLimits = (
  sql: LimitSql,
  config: NonNullable<ReturnType<typeof limitsFor>>,
  now = clock
) => {
  createLimitTables(sql);
  const heldRoots = new Set<string>();

  const queue = (id: string, kind: typeof Kind.Type) => {
    sql.exec(
      "INSERT OR IGNORE INTO agent_notices(id,kind) VALUES (?,?)",
      id,
      kind
    );
  };

  const day = () => Math.floor(now() / dayMs);

  const available = () => {
    const [row] = sql.exec(
      "SELECT requests FROM agent_usage WHERE day=?",
      day()
    );

    return Number(row?.requests ?? 0) < config.requestCap;
  };

  const exhausted = Deferred.makeUnsafe<boolean, HarnessFailure>();

  const charge = (
    signal: AbortSignal | undefined
  ): Promise<never> | undefined => {
    const date = day();

    const [row] = sql.exec(
      "INSERT INTO agent_usage VALUES (?,1) ON CONFLICT(day) DO UPDATE SET requests=requests+1 WHERE requests < ? RETURNING requests",
      date,
      config.requestCap
    );

    if (!row || Number(row.requests) === config.requestCap) {
      queue(`quota:${date}`, "quota");
    }

    if (row) {
      return undefined;
    }

    Deferred.doneUnsafe(exhausted, Effect.succeed(true));

    return Effect.runPromise(
      Effect.never,
      signal === undefined ? {} : { signal }
    );
  };

  const reserve = (
    request: string,
    reply: string,
    parent?: Defs.MessageRefValue
  ): number | undefined => {
    const at = now();

    const [existing] = sql.exec(
      "SELECT request FROM agent_threads WHERE request=?",
      request
    );

    if (existing) {
      return undefined;
    }

    let root = request;

    if (parent) {
      const ref = `${parent.senderDid}/${parent.messageId}`;

      const [prior] = sql.exec(
        "SELECT root FROM agent_threads WHERE reply=? OR request=?",
        ref,
        ref
      );

      root =
        prior === undefined
          ? ref
          : Schema.decodeUnknownSync(Schema.String)(prior.root);
    }

    const [window] = sql.exec(
      "SELECT COUNT(*) AS total,MIN(started) AS oldest FROM agent_threads WHERE root=? AND started>?",
      root,
      at - config.windowMs
    );

    if (Number(window?.total) >= config.answers) {
      const until = Number(window?.oldest) + config.windowMs;
      heldRoots.add(root);

      const [episode] = sql.exec(
        "INSERT INTO agent_episodes(root,clean) VALUES (?,0) ON CONFLICT(root) DO UPDATE SET clean=0 RETURNING id",
        root
      );

      queue(`hold:${Number(episode?.id)}`, "thread");

      return until;
    }

    if (Number(window?.total) === 0) {
      sql.exec("DELETE FROM agent_episodes WHERE root=? AND clean=1", root);
    }

    sql.exec(
      "INSERT INTO agent_threads VALUES (?,?,?,?)",
      request,
      reply,
      root,
      at
    );

    return undefined;
  };

  const flush = Effect.fn("Hosted.notices")(
    function* flush(
      keys: LoopKeys,
      journal: LoopJournal,
      mailbox: Pick<LoopMailbox, "send">,
      resolve: (name: string) => Effect.Effect<string, HarnessFailure>,
      hosts: readonly string[]
    ) {
      const rows = [
        ...sql.exec(
          "SELECT id,kind,envelope FROM agent_notices WHERE envelope IS NULL OR envelope <> '' ORDER BY rowid LIMIT 10"
        ),
      ];

      for (const raw of rows) {
        const row = yield* Schema.decodeUnknownEffect(Notice)(raw);
        const recipientDid = yield* resolve(config.desk);

        if (hosts.includes(recipientDid)) {
          return yield* new HarnessFailure({
            operation: "notice",
            reason: "Notice desk cannot be hosted",
          });
        }

        const recipientKeyId = `${recipientDid}#encryption`;

        const stored =
          row.envelope === null
            ? undefined
            : yield* Schema.decodeEffect(Wire)(row.envelope);

        const reseal = stored?.aad.recipientDid !== recipientDid;

        const envelope = reseal
          ? yield* seal({
              payload: yield* Schema.decodeUnknownEffect(
                Schema.toType(Defs.SigningPayload)
              )({
                aad: {
                  messageId: yield* journal.replyId(),
                  recipientDid,
                  recipientKeyId,
                  senderDid: keys.did,
                },
                autoReply: true,
                body: new TextEncoder().encode(reasons[row.kind]),
                suite,
                version: 1,
              }),
              recipientKey: yield* keys.resolve(
                recipientDid,
                recipientKeyId,
                "keyAgreement"
              ),
              recipientKeyId,
              signingKey: keys.signing,
              signingKeyId: `${keys.did}#atproto`,
            })
          : stored;

        if (reseal) {
          const encoded = yield* Schema.encodeEffect(Wire)(envelope);
          sql.exec(
            "UPDATE agent_notices SET envelope=? WHERE id=?",
            encoded,
            row.id
          );
        }

        yield* mailbox.send(envelope);
        sql.exec("UPDATE agent_notices SET envelope='' WHERE id=?", row.id);
      }

      return yield* Effect.void;
    },
    Effect.catchCause(() =>
      Effect.logWarning("Hosted desk notice remains queued")
    )
  );

  return {
    answered: (request: string) => {
      sql.exec(
        "UPDATE agent_threads SET started=? WHERE request=?",
        now(),
        request
      );
    },
    available,
    charge,
    disconnected: (incident: number) => {
      queue(`pause:${incident}`, "gateway");
      Deferred.doneUnsafe(
        exhausted,
        Effect.fail(
          new HarnessFailure({
            operation: "gateway",
            reason: "Model gateway interrupted; submission held",
          })
        )
      );
    },
    drained: () => {
      const open = [
        ...sql.exec("SELECT root FROM agent_episodes WHERE clean=0"),
      ];

      for (const row of open) {
        const root = Schema.decodeUnknownSync(Schema.String)(row.root);

        if (!heldRoots.has(root)) {
          sql.exec("UPDATE agent_episodes SET clean=1 WHERE root=?", root);
        }
      }

      heldRoots.clear();
    },
    exhausted: Deferred.await(exhausted),
    flush,
    hasNotices: () =>
      [
        ...sql.exec(
          "SELECT id FROM agent_notices WHERE envelope IS NULL OR envelope <> '' LIMIT 1"
        ),
      ].length > 0,
    nextDay: () => (day() + 1) * dayMs,
    pause: (incident: number) => {
      queue(`pause:${incident}`, "paused");
    },
    reserve,
  };
};

export type HostedLimits = ReturnType<typeof hostedLimits>;
