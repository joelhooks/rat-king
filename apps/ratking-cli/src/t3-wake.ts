import { DatabaseSync } from "node:sqlite";

import type { CommandResult } from "@rat-king/ratking-client/process";
import { runCommand } from "@rat-king/ratking-client/process";
import {
  projectionFile,
  readProbeProjection,
  readProjection,
  readWakeProjection,
} from "@rat-king/ratking-client/t3-projection";
import type { Projection } from "@rat-king/ratking-client/t3-projection";
import { Clock, Effect, Schema } from "effect";

export class RelayFault extends Schema.TaggedError<RelayFault>()("RelayFault", {
  reason: Schema.String,
}) {}

export const local = <A>(reason: string, tryRead: () => A) =>
  Effect.try({ catch: () => new RelayFault({ reason }), try: tryRead });

const ThreadView = Schema.Struct({
  activeRunId: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  latestRunId: Schema.NullOr(Schema.String),
  pendingRequestCount: Schema.Int,
  status: Schema.String,
  threadId: Schema.String,
});

const Show = Schema.fromJsonString(Schema.Struct({ thread: ThreadView }));

const diagnostic = (line: string) => {
  if (/ETIMEDOUT|timed?\s*out/iu.test(line)) {
    return "timeout";
  }

  if (/ECONNREFUSED|connection refused/iu.test(line)) {
    return "connection refused";
  }

  if (/ECONNRESET|EPIPE|socket closed|broken pipe/iu.test(line)) {
    return "connection lost";
  }

  if (/SQLITE_BUSY|database is locked/iu.test(line)) {
    return "database busy";
  }

  if (/EACCES|permission denied|unauthorized/iu.test(line)) {
    return "access denied";
  }

  if (/pending question|needs input/iu.test(line)) {
    return "input required";
  }

  return "unclassified";
};

const Accepted = Schema.Struct({
  delivery: Schema.Literals(["started", "queued"]),
  messageId: Schema.optionalKey(Schema.NonEmptyString),
  runId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
});

const Stored = Schema.Struct({
  delivery: Schema.Literal("stored"),
  messageId: Schema.NonEmptyString,
  runId: Schema.optionalKey(Schema.Null),
  threadId: Schema.NonEmptyString,
  wake: Schema.Literal("next"),
});

const SendResult = Schema.fromJsonString(
  Schema.Union([
    Accepted,
    Stored,
    Schema.Struct({
      delivery: Schema.Literal("answered"),
      requestId: Schema.NonEmptyString,
      threadId: Schema.NonEmptyString,
    }),
  ])
);

export type AcceptedWake = typeof Accepted.Type | typeof Stored.Type;

const idle = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

interface Gate {
  readonly seat: string;
  readonly prioritySender: boolean;
  readonly urgent?: boolean;
  readonly hold: (reason: string) => Effect.Effect<void>;
}

const refusal = (
  thread: Pick<
    typeof ThreadView.Type,
    "pendingRequestCount" | "activeRunId" | "status"
  >
) => {
  if (thread.pendingRequestCount !== 0) {
    return "pending request";
  }

  if (thread.activeRunId !== null || !idle.has(thread.status)) {
    return thread.status === "waiting"
      ? "thread waiting"
      : "thread active or not settled";
  }

  return "quiet window or projection mismatch";
};

export const wakeCheck = ({
  thread,
  projection,
  now,
  quietMs,
}: {
  readonly thread: typeof ThreadView.Type;
  readonly projection: typeof Projection.Type;
  readonly now: number;
  readonly quietMs: number;
}) => {
  const quietSince = Date.parse(
    projection.run_id === null
      ? projection.created_at
      : (projection.completed_at ?? projection.updated_at)
  );

  return !thread.archived &&
    projection.archived_at === null &&
    projection.deleted_at === null &&
    idle.has(thread.status) &&
    thread.activeRunId === null &&
    thread.pendingRequestCount === 0 &&
    thread.latestRunId === projection.run_id &&
    (projection.run_id === null
      ? thread.status === "idle"
      : thread.status !== "idle") &&
    Number.isFinite(quietSince) &&
    now - quietSince >= quietMs
    ? {
        activeRunId: thread.activeRunId,
        checkedAt: now,
        pendingRequestCount: thread.pendingRequestCount,
        projectionSchema: 120,
        quietMs,
        quietSince,
        settledRun: projection.run_id ?? `initial:${projection.created_at}`,
        status: thread.status,
      }
    : undefined;
};

const Waiting = Schema.Struct({
  cause: Schema.Literals([
    "waiting on a question",
    "waiting on approval",
    "waiting on delegated tasks",
    "unknown wait",
  ]),
  pending: Schema.Int,
  runId: Schema.NonEmptyString,
});

const waiting = (file: string, threadId: string) =>
  local("Could not read T3 wait cause", () => {
    const db = new DatabaseSync(file, { readOnly: true });

    try {
      const row = db
        .prepare(`WITH pending AS (
          SELECT kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending'
        ) SELECT r.run_id AS runId, (SELECT COUNT(*) FROM pending) AS pending, CASE
          WHEN EXISTS (SELECT 1 FROM pending WHERE kind = 'user_input') THEN 'waiting on a question'
          WHEN EXISTS (SELECT 1 FROM pending WHERE kind IS NULL OR kind NOT IN ('command','file-read','file-change','mcp-elicitation','permission')) THEN 'unknown wait'
          WHEN EXISTS (SELECT 1 FROM pending) THEN 'waiting on approval'
          WHEN EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents s WHERE s.thread_id = t.thread_id AND s.run_id = r.run_id AND s.status IN ('pending','running','waiting')) THEN 'waiting on delegated tasks'
          ELSE 'unknown wait' END AS cause
        FROM orchestration_v2_projection_threads t JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
        WHERE t.thread_id = ? AND t.archived_at IS NULL AND t.deleted_at IS NULL AND r.status = 'waiting'
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs other WHERE other.thread_id = t.thread_id
            AND other.status NOT IN ('completed','failed','cancelled','interrupted','rolled_back','waiting','queued'))
        ORDER BY r.ordinal DESC LIMIT 1`)
        .get(threadId, threadId);

      return row === undefined ? null : Schema.decodeUnknownSync(Waiting)(row);
    } finally {
      db.close();
    }
  }).pipe(Effect.orElseSucceed(() => null));

const canStore = (row: typeof Waiting.Type | null) =>
  row !== null &&
  (row.cause === "waiting on delegated tasks" ||
    row.cause === "waiting on approval");

const waitingCheck = Effect.fn("T3Relay.waitingCheck")(function* waitingCheck(
  file: string,
  threadId: string,
  gate: Gate
) {
  const row = yield* waiting(file, threadId);

  if (gate.urgent !== true || row === null || !canStore(row)) {
    yield* gate.hold(row?.cause ?? "unknown wait");

    return null;
  }

  const checkedAt = yield* Clock.currentTimeMillis;

  return {
    activeRunId: row.runId,
    checkedAt,
    pendingRequestCount: row.pending,
    projectionSchema: 120,
    quietMs: 0,
    quietSince: checkedAt,
    settledRun: row.runId,
    status: "waiting" as const,
  };
});

export type WakeProof = NonNullable<
  ReturnType<typeof wakeCheck> | Effect.Success<ReturnType<typeof waitingCheck>>
>;

const serverNotRunning = (sent: CommandResult, base: string) => {
  const missing = `No running T3 Code server uses ${base}. Start T3 Code, then retry.`;

  const lines = (sent.stderrTail ?? "").split(/\r?\n/u);
  const last = lines.findLastIndex((line) => line.trim().length > 0);

  return (
    sent.code === 1 &&
    sent.stdout === "" &&
    lines[last] === missing &&
    !lines
      .slice(0, last)
      .some((line) =>
        /\b(?:threadId|runId|messageId|requestId|delivery|thread|run)\b["']?\s*:/iu.test(
          line
        )
      )
  );
};

export const t3 = (binary: string, base: string) => {
  const file = projectionFile(base);

  const projection = (thread: string) =>
    readProjection(file, thread).pipe(
      Effect.mapError(({ reason }) => new RelayFault({ reason }))
    );

  const runningSince = (thread: string) =>
    local("Could not read T3 turn start", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const row = db
          .prepare(`SELECT unixepoch(json_extract(payload_json, '$.startedAt'), 'subsec') * 1000 AS started
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ? AND status = 'running' AND completed_at IS NULL
          ORDER BY ordinal DESC LIMIT 1`)
          .get(thread);

        return Schema.is(Schema.Finite)(row?.started) ? row.started : null;
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => null));

  const acceptedReceipt = (thread: string, marker: string) =>
    local("Could not reconcile T3 delivery against projection", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const rows = db
          .prepare(`SELECT r.run_id AS runId, m.message_id AS messageId FROM orchestration_v2_projection_messages m
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
        WHERE m.thread_id = ? AND m.role = 'user' AND substr(json_extract(m.payload_json, '$.text'), 1, length(?)) = ?
          AND (r.run_id IS NOT NULL OR (m.run_id IS NULL AND json_extract(m.payload_json, '$.delivery.wake') = 'next')) LIMIT 2`)
          .all(thread, marker, marker);

        const runs = Schema.decodeUnknownSync(
          Schema.Array(
            Schema.Struct({
              messageId: Schema.NonEmptyString,
              runId: Schema.NullOr(Schema.NonEmptyString),
            })
          )
        )(rows);

        if (runs.length > 1) {
          throw new Error("Ambiguous T3 acceptance");
        }

        const [match] = runs;

        if (match === undefined) {
          return null;
        }

        return match.runId === null
          ? Stored.make({
              delivery: "stored",
              messageId: match.messageId,
              threadId: thread,
              wake: "next",
            })
          : {
              delivery: "reconciled" as const,
              runId: match.runId,
              threadId: thread,
            };
      } finally {
        db.close();
      }
    });

  const show = Effect.fn("T3Relay.show")(function* show(
    threadId: string,
    timeoutMs: number
  ) {
    const shown = yield* runCommand(
      [
        binary,
        "thread",
        "show",
        "--base-dir",
        base,
        "--messages",
        "0",
        "--json",
        threadId,
      ],
      undefined,
      { timeoutMs }
    );

    if (shown.code !== 0) {
      return yield* new RelayFault({ reason: "T3 thread show failed" });
    }

    const { thread } = yield* Schema.decodeEffect(Show)(shown.stdout);

    return thread;
  });

  const wakeProjection = (threadId: string) =>
    readWakeProjection(file, threadId).pipe(
      Effect.map((row) => row ?? null),
      Effect.orElseSucceed(() => null)
    );

  type Snapshot = Effect.Success<ReturnType<typeof wakeProjection>>;

  const fallbackBlocked = (current: Snapshot) =>
    current !== null &&
    (current.unknownRunStatus === 1 ||
      current.pendingRequestCount !== 0 ||
      !idle.has(current.status) ||
      current.activeRunId !== null);

  const fallback = Effect.fn("T3Relay.fallback")(function* fallback(
    threadId: string,
    quietMs: number,
    row: Snapshot,
    gate?: Gate
  ) {
    const reason =
      row?.unknownRunStatus === 1
        ? "projection contains an unknown run status"
        : (row?.fallbackReason ?? "projection row or fields unavailable");

    yield* Effect.logWarning(
      `T3 wake check falling back to thread show: ${reason} (${gate?.seat ?? threadId})`
    );

    const thread = yield* show(threadId, gate === undefined ? 90_000 : 15_000);

    const current = yield* wakeProjection(threadId);

    const latest = current ?? (yield* projection(threadId));

    if (latest === undefined || thread.threadId !== threadId) {
      return yield* new RelayFault({
        reason: "T3 thread show disagrees with the projection",
      });
    }

    if (row?.unknownRunStatus === 1 || fallbackBlocked(current)) {
      if (gate !== undefined) {
        yield* gate.hold("projection busy, pending or unknown");
      }

      return null;
    }

    const proof = wakeCheck({
      now: yield* Clock.currentTimeMillis,
      projection: latest,
      quietMs,
      thread,
    });

    if (proof === undefined && gate !== undefined) {
      yield* gate.hold(refusal(thread));
    }

    return proof ?? null;
  });

  const check = Effect.fn("T3Relay.check")(function* check(
    threadId: string,
    quietMs: number,
    gate?: Gate
  ) {
    const row = yield* wakeProjection(threadId);

    if (
      row?.status === "waiting" &&
      row.unknownRunStatus === 0 &&
      gate !== undefined
    ) {
      return yield* waitingCheck(file, threadId, gate);
    }

    if (
      row !== null &&
      row.unknownRunStatus === 0 &&
      (row.fallbackReason === null ||
        (gate?.prioritySender === true &&
          row.fallbackReason === "background work may hold completion"))
    ) {
      const proof = wakeCheck({
        now: yield* Clock.currentTimeMillis,
        projection: row,
        quietMs,
        thread: {
          activeRunId: row.activeRunId,
          archived: row.archived_at !== null,
          latestRunId: row.run_id,
          pendingRequestCount: row.pendingRequestCount,
          status: row.status,
          threadId,
        },
      });

      if (proof === undefined && gate !== undefined) {
        yield* gate.hold(refusal(row));
      }

      return proof ?? null;
    }

    return yield* fallback(threadId, quietMs, row, gate);
  });

  const stillEligible = Effect.fn("T3Relay.stillEligible")(
    function* stillEligible(threadId: string, proof: WakeProof) {
      if (proof.status === "waiting") {
        const current = yield* waiting(file, threadId);

        return current?.runId === proof.activeRunId && canStore(current);
      }

      const latest = yield* readProbeProjection(file, threadId).pipe(
        Effect.orElseSucceed(() => null)
      );

      if (
        latest === undefined ||
        latest === null ||
        latest.archived_at !== null ||
        latest.deleted_at !== null ||
        latest.pendingRequestCount !== 0 ||
        latest.activeRunId !== null ||
        !idle.has(latest.status) ||
        latest.status !== proof.status ||
        (latest.run_id ?? `initial:${latest.created_at}`) !== proof.settledRun
      ) {
        return false;
      }

      return true;
    }
  );

  let outage = false;

  const send = Effect.fn("T3Relay.deliver")(function* send(
    threadId: string,
    text: string,
    proof: WakeProof
  ) {
    if (!(yield* stillEligible(threadId, proof))) {
      return null;
    }

    const next = proof.status === "waiting";

    const sent = yield* runCommand(
      [
        binary,
        "thread",
        "send",
        "--base-dir",
        base,
        "--json",
        ...(next ? ["--wake", "next"] : []),
        threadId,
        "-",
      ],
      new TextEncoder().encode(text),
      { captureStderrTail: true }
    );

    if (serverNotRunning(sent, base)) {
      if (!outage) {
        outage = true;
        yield* Effect.logWarning(
          "No running T3 Code server; holding mail for retry"
        );
      }

      return "unavailable" as const;
    }

    outage = false;

    if (sent.code === 2) {
      return null;
    }

    if (sent.code !== 0) {
      const tail = sent.stderrTail?.trim() ?? "";

      const reasons = tail.split(/\r?\n/u).slice(-3).map(diagnostic).join(", ");

      return yield* new RelayFault({
        reason: `T3 acceptance is unknown (exit ${sent.code}; stderr: ${tail.length > 0 ? reasons : "empty"})`,
      });
    }

    const receipt = yield* Schema.decodeEffect(SendResult)(sent.stdout);

    if (receipt.threadId !== threadId) {
      return yield* new RelayFault({
        reason: "T3 acceptance is for a different thread",
      });
    }

    if (
      receipt.delivery !== "answered" &&
      (receipt.delivery === "stored") !== next
    ) {
      return yield* new RelayFault({ reason: "Unexpected T3 delivery mode" });
    }

    return receipt;
  });

  return { acceptedReceipt, check, projection, runningSince, send };
};
