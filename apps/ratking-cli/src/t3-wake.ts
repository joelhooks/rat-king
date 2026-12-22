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

const Approval = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

const ThreadView = Schema.Struct({
  activeRunId: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  latestRunId: Schema.NullOr(Schema.String),
  pendingBackgroundTasks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        awaited: Schema.optionalKey(Schema.Boolean),
        kind: Schema.String,
      })
    )
  ),
  pendingQuestionRequestIds: Schema.optionalKey(Schema.Array(Schema.String)),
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

const SendResult = Schema.fromJsonString(
  Schema.Union([
    Accepted,
    Schema.Struct({
      delivery: Schema.Literal("answered"),
      requestId: Schema.NonEmptyString,
      threadId: Schema.NonEmptyString,
    }),
  ])
);

export type AcceptedWake = typeof Accepted.Type;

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
  readonly pastMaxHold?: boolean;
  readonly hold: (reason: string) => Effect.Effect<void>;
}

const onlyDelegatedTasks = ({
  pendingBackgroundTasks: tasks = [],
}: typeof ThreadView.Type) =>
  tasks.some(({ kind }) => kind === "subagent") &&
  tasks.every(
    ({ kind, awaited }) =>
      kind === "subagent" ||
      ((kind === "command" || kind === "monitor") && awaited !== true)
  );

const onlyDelegatedTasksOrMonitors = ({
  pendingBackgroundTasks: tasks = [],
}: typeof ThreadView.Type) =>
  tasks.some(
    ({ kind, awaited }) =>
      kind === "subagent" || (kind === "monitor" && awaited === true)
  ) &&
  tasks.every(
    ({ kind, awaited }) =>
      kind === "subagent" ||
      kind === "monitor" ||
      (kind === "command" && awaited !== true)
  );

export const stoppedInT3 = "thread stopped in T3";

const ordinaryOnly = (gate: Gate | undefined): gate is Gate =>
  gate !== undefined && gate.urgent !== true && !gate.prioritySender;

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
      ? "unknown wait"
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

interface WakeProof extends NonNullable<ReturnType<typeof wakeCheck>> {
  readonly delegated?: boolean;
  readonly haltOnStop?: boolean;
}

const requestCause = (file: string, threadId: string) =>
  local("Could not read T3 request kind", () => {
    const db = new DatabaseSync(file, { readOnly: true });

    try {
      const requests = db
        .prepare(
          "SELECT kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending'"
        )
        .all(threadId);

      if (requests.some(({ kind }) => kind === "user_input")) {
        return "waiting on a question";
      }

      return requests.length > 0 &&
        requests.every(({ kind }) => Schema.is(Approval)(kind))
        ? "waiting on approval"
        : "unknown wait";
    } finally {
      db.close();
    }
  }).pipe(Effect.orElseSucceed(() => "unknown wait"));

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

  const stoppedWithoutNewerRun = (thread: string) =>
    local("Could not read T3 stop requests", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_turn_items stop
              JOIN orchestration_v2_projection_runs r ON r.run_id = stop.run_id AND r.thread_id = stop.thread_id
              WHERE stop.thread_id = ? AND stop.type = 'run_interrupt_request' AND stop.status <> 'cancelled' AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs later WHERE later.thread_id = r.thread_id
                  AND later.ordinal > r.ordinal AND later.status NOT IN ('queued', 'cancelled')
              ) LIMIT 1`)
            .get(thread) !== undefined
        );
      } finally {
        db.close();
      }
    });

  const taskNeedsPerson = (thread: string) =>
    local("Could not read T3 background work", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_provider_threads p,
              json_each(p.payload_json, '$.pendingBackgroundTasks') task
              WHERE p.thread_id = ? AND json_extract(task.value, '$.needsUserAction') = 1 LIMIT 1`)
            .get(thread) !== undefined
        );
      } finally {
        db.close();
      }
    });

  const acceptedRun = (thread: string, marker: string) =>
    local("Could not reconcile T3 delivery against projection", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const rows = db
          .prepare(`SELECT DISTINCT m.run_id AS runId FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
        WHERE m.thread_id = ? AND m.role = 'user' AND substr(json_extract(m.payload_json, '$.text'), 1, length(?)) = ? LIMIT 2`)
          .all(thread, marker, marker);

        const runs = Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ runId: Schema.String }))
        )(rows);

        if (runs.length > 1) {
          throw new Error("Ambiguous T3 acceptance");
        }

        return runs[0]?.runId ?? null;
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

  const finishedBehindTasks = (
    current: Snapshot,
    thread: typeof ThreadView.Type
  ) =>
    current?.fallbackReason === "background work may hold completion" &&
    current.status === "completed" &&
    current.completed_at !== null &&
    thread.status === "waiting" &&
    thread.activeRunId === null &&
    thread.pendingRequestCount === 0 &&
    (thread.pendingQuestionRequestIds?.length ?? 0) === 0;

  const backgroundWait = (
    current: Snapshot,
    thread: typeof ThreadView.Type,
    gate: Gate | undefined
  ) => {
    if (!finishedBehindTasks(current, thread)) {
      return "none";
    }

    if (onlyDelegatedTasks(thread)) {
      return "delegated";
    }

    return gate?.pastMaxHold === true && onlyDelegatedTasksOrMonitors(thread)
      ? "monitored"
      : "none";
  };

  const monitorHold = Effect.fn("T3Relay.monitorHold")(function* monitorHold(
    threadId: string
  ) {
    if (yield* taskNeedsPerson(threadId)) {
      return "waiting on a person";
    }

    return (yield* stoppedWithoutNewerRun(threadId)) ? stoppedInT3 : undefined;
  });

  const stoppedBeforeSend = (threadId: string, proof: WakeProof) =>
    proof.haltOnStop === true
      ? stoppedWithoutNewerRun(threadId).pipe(Effect.orElseSucceed(() => true))
      : Effect.succeed(false);

  const fallbackReason = (row: Snapshot) =>
    row?.unknownRunStatus === 1
      ? "projection contains an unknown run status"
      : (row?.fallbackReason ?? "projection row or fields unavailable");

  const proveFallback = Effect.fn("T3Relay.proveFallback")(
    function* proveFallback({
      gate,
      projection: latest,
      quietMs,
      thread,
      wait,
    }: {
      readonly gate: Gate | undefined;
      readonly projection: typeof Projection.Type;
      readonly quietMs: number;
      readonly thread: typeof ThreadView.Type;
      readonly wait: ReturnType<typeof backgroundWait>;
    }) {
      const delegated = wait === "delegated";
      const monitored = wait === "monitored";

      const released =
        monitored ||
        (delegated && (gate?.urgent === true || gate?.pastMaxHold === true));

      const proof = wakeCheck({
        now: yield* Clock.currentTimeMillis,
        projection: latest,
        quietMs,
        thread: released ? { ...thread, status: "completed" } : thread,
      });

      if (proof === undefined) {
        if (gate !== undefined) {
          yield* gate.hold(
            delegated ? "waiting on delegated tasks" : refusal(thread)
          );
        }

        return null;
      }

      const accepted: WakeProof = {
        ...proof,
        delegated,
        haltOnStop: monitored || ordinaryOnly(gate),
      };

      return accepted;
    }
  );

  const fallback = Effect.fn("T3Relay.fallback")(function* fallback(
    threadId: string,
    quietMs: number,
    row: Snapshot,
    gate?: Gate
  ) {
    const reason = fallbackReason(row);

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

    const wait = backgroundWait(current, thread, gate);

    const blocked =
      wait === "monitored" ? yield* monitorHold(threadId) : undefined;

    if (blocked !== undefined && gate !== undefined) {
      yield* gate.hold(blocked);

      return null;
    }

    return yield* proveFallback({
      gate,
      projection: latest,
      quietMs,
      thread,
      wait,
    });
  });

  const check = Effect.fn("T3Relay.check")(function* check(
    threadId: string,
    quietMs: number,
    gate?: Gate
  ) {
    const row = yield* wakeProjection(threadId);

    if (row !== null && row.pendingRequestCount > 0 && gate !== undefined) {
      yield* gate.hold(yield* requestCause(file, threadId));

      return null;
    }

    if (ordinaryOnly(gate) && (yield* stoppedWithoutNewerRun(threadId))) {
      yield* gate.hold(stoppedInT3);

      return null;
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

      if (proof === undefined) {
        return null;
      }

      const accepted: WakeProof = { ...proof, haltOnStop: ordinaryOnly(gate) };

      return accepted;
    }

    return yield* fallback(threadId, quietMs, row, gate);
  });

  let outage = false;

  const send = Effect.fn("T3Relay.deliver")(function* send(
    threadId: string,
    text: string,
    proof: WakeProof
  ) {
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
      return null;
    }

    if (yield* stoppedBeforeSend(threadId, proof)) {
      return "stopped" as const;
    }

    const sent = yield* runCommand(
      [binary, "thread", "send", "--base-dir", base, "--json", threadId, "-"],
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

    return receipt;
  });

  return { acceptedRun, check, projection, runningSince, send };
};
