import { DatabaseSync } from "node:sqlite";

import type { CommandResult } from "@rat-king/ratking-client/process";
import { runCommand } from "@rat-king/ratking-client/process";
import {
  isCompactionByT3,
  isIdleCompaction,
  projectionFile,
  readProbeProjection,
  readProjection,
  readWakeProjection,
  t3Base,
} from "@rat-king/ratking-client/t3-projection";
import type { Projection } from "@rat-king/ratking-client/t3-projection";
import { Clock, Effect, Option, Schema } from "effect";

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
        taskId: Schema.optionalKey(Schema.String),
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
  if (/SQLITE_BUSY|database is locked|LockTimeoutError/iu.test(line)) {
    return "database busy";
  }

  if (/ETIMEDOUT|timed?\s*out/iu.test(line)) {
    return "timeout";
  }

  if (/ECONNREFUSED|connection refused/iu.test(line)) {
    return "connection refused";
  }

  if (/ECONNRESET|EPIPE|socket closed|broken pipe/iu.test(line)) {
    return "connection lost";
  }

  if (/could not reach the T3 Code server/iu.test(line)) {
    return "server unreachable";
  }

  if (/EACCES|permission denied|unauthorized/iu.test(line)) {
    return "access denied";
  }

  if (/pending question|needs input/iu.test(line)) {
    return "input required";
  }

  return "unclassified";
};

export const diagnosis = (stderr: string) => {
  if (stderr.trim() === "") {
    return "empty";
  }

  const known = new Set(stderr.split(/\r?\n/u).map(diagnostic));

  known.delete("unclassified");

  return known.size === 0 ? "unclassified" : [...known].join(", ");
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

const Saved = Schema.Struct({
  delivery: Schema.Literal("stored"),
  messageId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
});

const SaveResult = Schema.fromJsonString(Saved);

export type SavedMail = typeof Saved.Type;

const idle = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export type HoldBound = "limit" | "turn";

interface Gate {
  readonly seat: string;
  readonly person?: boolean;
  readonly prioritySender: boolean;
  readonly urgent?: boolean;
  readonly pastMaxHold?: boolean;
  readonly pastUrgentPatience?: boolean;
  readonly pastCommandPatience?: boolean;
  readonly unusedQuietMs?: number | undefined;
  readonly hold: (reason: string, bound?: HoldBound) => Effect.Effect<void>;
}

type BackgroundTask = NonNullable<
  (typeof ThreadView.Type)["pendingBackgroundTasks"]
>[number];

interface BackgroundWait {
  readonly delegated?: boolean;
  readonly label: string;
  readonly releases: "command" | "never" | "patience" | "reply";
}

const pullRequestWatch = ({ kind, taskId }: BackgroundTask) =>
  kind === "monitor" && taskId?.startsWith("pull-request-watch:") === true;

const knownTasks = new Set([
  "background_task",
  "command",
  "monitor",
  "subagent",
]);

const awaitedWait = (
  awaited: readonly BackgroundTask[]
): BackgroundWait | undefined => {
  if (awaited.some(({ kind }) => kind === "command")) {
    return { label: "waiting on an awaited command", releases: "command" };
  }

  const watches = awaited.filter(pullRequestWatch).length;

  const monitors =
    awaited.filter(({ kind }) => kind === "monitor").length - watches;

  if (monitors > 0) {
    return {
      label:
        monitors === 1
          ? "waiting on a monitor"
          : `waiting on ${monitors} monitors`,
      releases: "patience",
    };
  }

  if (watches === 0) {
    return undefined;
  }

  return {
    label:
      watches === 1
        ? "waiting on a pull request watch"
        : `waiting on ${watches} pull request watches`,
    releases: "reply",
  };
};

const taskWait = (
  tasks: readonly BackgroundTask[]
): BackgroundWait | undefined => {
  if (tasks.some(({ kind }) => !knownTasks.has(kind))) {
    return undefined;
  }

  if (tasks.some(({ kind }) => kind === "background_task")) {
    return { label: "waiting on provider background work", releases: "never" };
  }

  const awaited = awaitedWait(tasks.filter((task) => task.awaited === true));

  if (awaited === undefined && tasks.some(({ kind }) => kind === "subagent")) {
    return {
      delegated: true,
      label: "waiting on delegated tasks",
      releases: "reply",
    };
  }

  return awaited;
};

const releasedBy = (wait: BackgroundWait | undefined, gate: Gate | undefined) =>
  wait !== undefined &&
  wait.releases !== "never" &&
  (gate?.pastMaxHold === true ||
    (wait.releases === "reply" && gate?.urgent === true) ||
    (wait.releases !== "reply" && gate?.pastUrgentPatience === true) ||
    (wait.releases === "command" && gate?.pastCommandPatience === true));

export const stoppedInT3 = "thread stopped in T3";

const queueHeldInT3 = "message queue held in T3";

const waitingOnPerson = "waiting on a person";

const waitingOnQuestion = "waiting on a question";

const waitingOnApproval = "waiting on approval";

export const needsPerson: ReadonlySet<string> = new Set([
  stoppedInT3,
  queueHeldInT3,
  waitingOnPerson,
  waitingOnQuestion,
  waitingOnApproval,
]);

const unknownWait = "unknown wait";

const pendingRequest = "pending request";

export const mayNeedPerson = (hold: string | undefined) =>
  hold !== undefined &&
  (needsPerson.has(hold) || hold === unknownWait || hold === pendingRequest);

const turnUnsettled = "thread active or not settled";

const insideQuietWindow = "quiet window or projection mismatch";

const refusal = (
  thread: Pick<
    typeof ThreadView.Type,
    "pendingRequestCount" | "activeRunId" | "status"
  >
) => {
  if (thread.pendingRequestCount !== 0) {
    return pendingRequest;
  }

  if (thread.activeRunId !== null || !idle.has(thread.status)) {
    return thread.status === "waiting" ? unknownWait : turnUnsettled;
  }

  return insideQuietWindow;
};

const turnBound = (reason: string) =>
  reason === turnUnsettled || reason === insideQuietWindow ? "turn" : undefined;

export const wakeCheck = ({
  thread,
  projection,
  now,
  quietMs,
  usedAt,
}: {
  readonly thread: typeof ThreadView.Type;
  readonly projection: typeof Projection.Type;
  readonly now: number;
  readonly quietMs: number;
  readonly usedAt?: string | null;
}) => {
  const latestAt =
    projection.run_id === null
      ? projection.created_at
      : (projection.completed_at ?? projection.updated_at);

  const quietSince = Date.parse(usedAt ?? latestAt);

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
  readonly pastStop?: boolean;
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
        return waitingOnQuestion;
      }

      return requests.length > 0 &&
        requests.every(({ kind }) => Schema.is(Approval)(kind))
        ? waitingOnApproval
        : unknownWait;
    } finally {
      db.close();
    }
  }).pipe(Effect.orElseSucceed(() => unknownWait));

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

const programMissing = (sent: CommandResult, binary: string) => {
  const line = sent.stderrTail?.trim() ?? "";

  return (
    (sent.code === 126 || sent.code === 127) &&
    sent.stdout === "" &&
    line.startsWith(`${binary}: `) &&
    /^(?:line )?\d+: .+$/u.test(line.slice(binary.length + 2))
  );
};

const sameThread = <A extends { readonly threadId: string }>(
  receipt: A,
  threadId: string
) =>
  receipt.threadId === threadId
    ? Effect.succeed(receipt)
    : Effect.fail(
        new RelayFault({
          reason: "T3 acceptance is for a different thread",
        })
      );

const HookSession = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]+$/u));

const supportTtl = 600_000;

const personGap = 3_600_000;

const day = 86_400_000;

const visitPage = 5000;

const clockDrift = 60_000;

const visitTypes = "('thread.visited', 'thread.visit-recorded')";

const Unread = Schema.Struct({ before: Schema.Finite, newest: Schema.Finite });

const VisitPage = Schema.Struct({
  oldest: Schema.NullOr(Schema.Finite),
  visit: Schema.NullOr(Schema.Finite),
});

const Printout = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optionalKey(Schema.Unknown),
    messages: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  })
);

const PrintedMail = Schema.Struct({
  body: Schema.NonEmptyString,
  id: Schema.String,
});

const printedIds = (output: string) =>
  [output, ...output.split("\n")].flatMap((text) => {
    const printout = Schema.decodeOption(Printout)(text);

    return Option.isSome(printout)
      ? [printout.value.message, ...(printout.value.messages ?? [])].flatMap(
          (entry) => (Schema.is(PrintedMail)(entry) ? [entry.id] : [])
        )
      : [];
  });

const RatkingCommand = Schema.Struct({
  input: Schema.String,
  output: Schema.NullOr(Schema.String),
  status: Schema.String,
});

const shortestId = 8;

const namesIn = (text: string) => new Set(text.match(/\w{8,}/gu));

const isNamed = (id: string, names: ReadonlySet<string>) =>
  !id.includes("@") &&
  Array.from({ length: id.length - shortestId + 1 }, (_, more) =>
    id.slice(0, shortestId + more)
  ).some((start) => names.has(start));

const Ended = Schema.Struct({ endedAt: Schema.NullOr(Schema.String) });

export const t3Database = t3Base.pipe(Effect.map(projectionFile));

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

  const openRequests = (thread: string) =>
    local("Could not read which T3 requests are open", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const rows = db
          .prepare(
            "SELECT runtime_request_id AS id FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending'"
          )
          .all(thread);

        return Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ id: Schema.NonEmptyString }))
        )(rows).map(({ id }) => id);
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed((): string[] => []));

  const hookSession = (thread: string) =>
    local("Could not read which agent session runs the T3 turn", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const row = db
          .prepare(`SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS session
            FROM orchestration_v2_projection_runs r
            JOIN orchestration_v2_projection_provider_threads p
              ON p.provider_thread_id = json_extract(r.payload_json, '$.providerThreadId')
            WHERE r.thread_id = ? AND r.status = 'running' AND r.completed_at IS NULL
              AND NOT (json_extract(r.payload_json, '$.freshContext') IS 1 AND (
                SELECT json_extract(prompt.payload_json, '$.scheduledTaskId')
                  FROM orchestration_v2_projection_turn_items prompt
                  WHERE prompt.run_id = r.run_id AND +prompt.thread_id = r.thread_id AND prompt.type = 'user_message'
                  ORDER BY prompt.ordinal LIMIT 1) IS NOT NULL)
              AND p.driver IN ('claudeAgent', 'codex')
            ORDER BY r.ordinal DESC LIMIT 1`)
          .get(thread);

        return Schema.is(HookSession)(row?.session) ? row.session : null;
      } finally {
        db.close();
      }
    });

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
                  AND NOT ${isIdleCompaction("later")}
              ) LIMIT 1`)
            .get(thread) !== undefined
        );
      } finally {
        db.close();
      }
    });

  const queueHeld = (thread: string) =>
    local("Could not read T3's message queue", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ? AND status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1 LIMIT 1`)
            .get(thread) !== undefined
        );
      } finally {
        db.close();
      }
    });

  const personHold = Effect.fn("T3Relay.personHold")(function* personHold(
    thread: string,
    person: boolean
  ) {
    const stopped = yield* stoppedWithoutNewerRun(thread);

    if (stopped && !person) {
      return { hold: stoppedInT3, stopped };
    }

    return {
      hold: (yield* queueHeld(thread)) ? queueHeldInT3 : undefined,
      stopped,
    };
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

  const personActiveSince = (thread: string, since: number) =>
    local("Could not read who last used the T3 thread", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_runs r
              CROSS JOIN orchestration_v2_projection_messages m ON m.run_id = r.run_id AND m.thread_id = r.thread_id
              WHERE r.thread_id = ? AND (r.completed_at IS NULL OR unixepoch(r.completed_at, 'subsec') * 1000 > ?) AND m.role = 'user'
                AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'
              UNION ALL SELECT 1 FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ? AND status = 'resolved' AND unixepoch(resolved_at, 'subsec') * 1000 > ? LIMIT 1`)
            .get(thread, since, thread, since) !== undefined
        );
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => true));

  const personStoppedSince = (thread: string, since: number) =>
    local("Could not read who last stopped the T3 thread", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_turn_items stop
              LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = stop.run_id AND r.thread_id = stop.thread_id
              WHERE stop.thread_id = ? AND stop.type = 'run_interrupt_request'
                AND json_extract(stop.payload_json, '$.stoppedBy.threadId') IS NULL
                AND MAX(unixepoch(stop.updated_at, 'subsec'), COALESCE(unixepoch(r.completed_at, 'subsec'), 0)) * 1000 > ? LIMIT 1`)
            .get(thread, since) !== undefined
        );
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => true));

  const personLookedSince = (thread: string, since: number) =>
    local("Could not read who last looked at the T3 thread", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT MAX(event_type IN ${visitTypes}
                AND (unixepoch(occurred_at, 'subsec') * 1000 <= ?) IS NOT 1) AS looked
              FROM orchestration_events
              WHERE aggregate_kind = 'thread' AND stream_id = ? AND sequence >= COALESCE((
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind = 'thread' AND stream_id = ? AND unixepoch(occurred_at, 'subsec') * 1000 <= ?
                ORDER BY sequence DESC LIMIT 1), 0)`)
            .get(since, thread, thread, since)?.looked !== 0
        );
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => true));

  let visitedAt = Number.NEGATIVE_INFINITY;
  let warnedAt = Number.NEGATIVE_INFINITY;
  let readTo = 0;
  let unread: typeof Unread.Type | undefined;

  const findVisit = (since: number, until: number) =>
    local("Could not read T3's visits", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const { before, newest } =
          unread ??
          Schema.decodeUnknownSync(Unread)(
            db
              .prepare(
                "SELECT COALESCE(MAX(sequence), 0) AS before, COALESCE(MAX(sequence), 0) AS newest FROM orchestration_events"
              )
              .get()
          );

        const after = Math.max(readTo, before - visitPage);

        const { oldest, visit } = Schema.decodeUnknownSync(VisitPage)(
          db
            .prepare(`SELECT MIN(at) AS oldest, MAX(CASE WHEN event_type IN ${visitTypes} AND at <= ? THEN at END) AS visit
              FROM (SELECT event_type, unixepoch(occurred_at, 'subsec') * 1000 AS at
                FROM orchestration_events WHERE sequence > ? AND sequence <= ?)`)
            .get(until, after, before)
        );

        if (visit !== null && visit > since) {
          visitedAt = visit;
          unread = undefined;

          return "found";
        }

        if (after <= readTo || (oldest !== null && oldest <= since)) {
          readTo = newest;
          unread = undefined;

          return "none";
        }

        unread = { before: after, newest };

        return "unread";
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => "unread" as const));

  const visitsLogged = Effect.fn("T3Relay.visitsLogged")(
    function* visitsLogged() {
      const now = yield* Clock.currentTimeMillis;

      if (now - visitedAt < day && visitedAt <= now + clockDrift) {
        return true;
      }

      const found = yield* findVisit(now - day, now + clockDrift);

      if (found === "none" && now - warnedAt >= day) {
        warnedAt = now;
        yield* Effect.logWarning(
          "T3 logged no visit to any thread in the last 24 hours, so the relay can't tell which ones people read; every thread keeps quietMinutes"
        );
      }

      return found === "found";
    }
  );

  const lastUsed = (
    thread: string,
    { created_at, run_id, updated_at }: typeof Projection.Type
  ) =>
    local("Could not read which turns a watch started", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const row = db
          .prepare(`SELECT r.completed_at AS endedAt FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = ?
              AND r.ordinal <= (SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ?)
              AND NOT (
                (${isCompactionByT3("r")} OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages prompt
                  WHERE prompt.message_id = json_extract(r.payload_json, '$.userMessageId') AND prompt.thread_id = r.thread_id
                    AND substr(prompt.message_id, 1, 15) = 'message:awakes:'
                    AND json_extract(prompt.payload_json, '$.createdBy') = 'agent'
                    AND json_extract(prompt.payload_json, '$.creationSource') = 'server'
                    AND json_extract(prompt.payload_json, '$.notification.source.kind') = 'monitor'))
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages said
                  WHERE said.run_id = r.run_id AND said.role = 'user'
                    AND COALESCE(json_extract(said.payload_json, '$.createdBy'), 'user') = 'user')
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                  WHERE request.thread_id = r.thread_id AND request.status = 'resolved'
                    AND julianday(request.resolved_at) BETWEEN julianday(json_extract(r.payload_json, '$.startedAt')) AND julianday(r.completed_at))
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items stop
                  WHERE stop.thread_id = r.thread_id AND stop.run_id = r.run_id AND stop.type = 'run_interrupt_request')
              )
            ORDER BY r.completed_at IS NULL DESC, r.completed_at DESC LIMIT 1`)
          .get(thread, run_id);

        return row === undefined
          ? created_at
          : (Schema.decodeUnknownSync(Ended)(row).endedAt ?? updated_at);
      } finally {
        db.close();
      }
    }).pipe(Effect.orElseSucceed(() => null));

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

  const savedMessage = (thread: string, marker: string) =>
    local("Could not look for mail saved in T3", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const row = db
          .prepare(`SELECT message_id AS messageId FROM orchestration_v2_projection_messages
            WHERE thread_id = ? AND role = 'user' AND json_extract(payload_json, '$.delivery.wake') = 'next'
              AND substr(json_extract(payload_json, '$.text'), 1, length(?)) = ? LIMIT 1`)
          .get(thread, marker, marker);

        return Schema.is(Schema.String)(row?.messageId) ? row.messageId : null;
      } finally {
        db.close();
      }
    });

  const tookAsAnswer = (thread: string, marker: string) =>
    local("Could not look for the send among T3's answers", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return (
          db
            .prepare(`SELECT 1 FROM orchestration_v2_projection_turn_items item, json_tree(item.payload_json, '$.questionAnswer.answers') answer
              WHERE item.thread_id = ? AND item.type = 'user_input_request' AND substr(answer.atom, 1, length(?)) = ? LIMIT 1`)
            .get(thread, marker, marker) !== undefined
        );
      } finally {
        db.close();
      }
    });

  const trace = (thread: string, marker: string) =>
    local("Could not look for a trace of the send in T3", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const found = db
          .prepare(`SELECT 1 FROM orchestration_v2_projection_messages
            WHERE thread_id = ? AND substr(json_extract(payload_json, '$.text'), 1, length(?)) = ? LIMIT 1`)
          .get(thread, marker, marker);

        if (found !== undefined) {
          return "found";
        }

        const running = db
          .prepare(
            "SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ? AND status = 'running' AND completed_at IS NULL LIMIT 1"
          )
          .get(thread);

        return running === undefined ? "none" : "running";
      } finally {
        db.close();
      }
    });

  const readBy = (thread: string, messageId: string) =>
    local("Could not check whether a T3 turn read saved mail", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const row = db
          .prepare(`SELECT attempt.run_id AS runId
            FROM orchestration_v2_projection_run_attempts attempt,
              json_each(attempt.payload_json, '$.contextMessageIds') context
            WHERE attempt.thread_id = ? AND json_valid(attempt.payload_json)
              AND json_array_length(attempt.payload_json, '$.contextMessageIds') > 0
              AND context.value = ? AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_turns turn
                WHERE turn.thread_id = attempt.thread_id AND turn.run_attempt_id = attempt.attempt_id
                  AND turn.status <> 'pending' AND turn.started_at IS NOT NULL
                  AND json_extract(turn.payload_json, '$.nativeTurnRef') IS NOT NULL
                  AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
              ) LIMIT 1`)
          .get(thread, messageId);

        return Schema.is(Schema.String)(row?.runId) ? row.runId : null;
      } finally {
        db.close();
      }
    });

  const ratkingCommands = (thread: string, since: number) =>
    local("Could not read what the T3 thread printed", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return db
          .prepare(`SELECT i.status AS status, json_extract(i.payload_json, '$.input') AS input,
              json_extract(i.payload_json, '$.output') AS output
              FROM orchestration_v2_projection_runs r
              CROSS JOIN orchestration_v2_projection_turn_items i ON i.run_id = r.run_id AND +i.thread_id = r.thread_id
              WHERE r.thread_id = ? AND (r.completed_at IS NULL OR unixepoch(r.completed_at, 'subsec') * 1000 >= ?)
                AND i.type = 'command_execution' AND i.status IN ('completed', 'failed')
                AND unixepoch(json_extract(i.payload_json, '$.startedAt'), 'subsec') * 1000 >= ?
                AND instr(json_extract(i.payload_json, '$.input'), 'ratking') > 0`)
          .all(thread, since, since)
          .flatMap((row) => (Schema.is(RatkingCommand)(row) ? [row] : []));
      } finally {
        db.close();
      }
    });

  const printedBy = (thread: string, since: number) =>
    ratkingCommands(thread, since).pipe(
      Effect.map(
        (commands) =>
          new Set(
            commands.flatMap(({ output, status }) =>
              status === "completed" && output !== null
                ? printedIds(output)
                : []
            )
          )
      )
    );

  const mailSeen = (thread: string, since: number, ids: readonly string[]) =>
    ratkingCommands(thread, since).pipe(
      Effect.map((commands) => {
        const outputs = commands.flatMap(({ output }) =>
          output === null ? [] : [output]
        );

        const listed = namesIn(outputs.join("\n"));
        const used = namesIn(commands.map(({ input }) => input).join("\n"));
        const whole = new Set(outputs.flatMap(printedIds));
        const seen = new Map<string, "listed" | "opened">();

        for (const id of ids) {
          if (whole.has(id) || isNamed(id, used)) {
            seen.set(id, "opened");
          } else if (isNamed(id, listed)) {
            seen.set(id, "listed");
          }
        }

        return seen;
      })
    );

  const sideTask = (thread: string) =>
    local("Could not read whether the T3 thread is a side task", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const { parent } = Schema.decodeUnknownSync(
          Schema.Struct({ parent: Schema.NullOr(Schema.String) })
        )(
          db
            .prepare(
              "SELECT json_extract(payload_json, '$.lineage.relationshipToParent') AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?"
            )
            .get(thread)
        );

        return parent === "subagent";
      } finally {
        db.close();
      }
    });

  let support: { readonly at: number; readonly saves: boolean } | undefined;

  const readSupport = Effect.fn("T3Relay.readSupport")(function* readSupport() {
    const help = yield* runCommand(
      [binary, "thread", "send", "--help"],
      undefined,
      { timeoutMs: 15_000 }
    ).pipe(Effect.orElseSucceed(() => null));

    if (help === null || help.code !== 0 || !help.stdout.includes("--json")) {
      support = undefined;

      yield* Effect.logWarning(
        "Could not tell whether T3 can save mail; holding it"
      );

      return null;
    }

    const found = /--wake\b[^\n]*\(choices:[^)\n]*\bnext\b/u.test(help.stdout);

    support = { at: yield* Clock.currentTimeMillis, saves: found };

    return found;
  });

  const saves = Effect.gen(function* saves() {
    const now = yield* Clock.currentTimeMillis;

    return support !== undefined &&
      now >= support.at &&
      now - support.at < supportTtl
      ? support.saves
      : yield* readSupport();
  });

  const savable = Effect.fn("T3Relay.savable")(function* savable(
    threadId: string
  ) {
    const row = yield* readProbeProjection(file, threadId).pipe(
      Effect.orElseSucceed(() => null)
    );

    return (
      row !== undefined &&
      row !== null &&
      row.archived_at === null &&
      row.deleted_at === null &&
      row.pendingRequestCount === 0 &&
      (yield* personHold(threadId, false).pipe(
        Effect.map(({ hold }) => hold === undefined),
        Effect.orElseSucceed(() => false)
      ))
    );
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

  const onlyRunning = (current: Snapshot) =>
    current?.status === "running" &&
    current.unknownRunStatus === 0 &&
    current.pendingRequestCount === 0;

  const finishedBehindTasks = (
    current: Snapshot,
    thread: typeof ThreadView.Type
  ) =>
    (current?.fallbackReason === "background work may hold completion" ||
      current?.fallbackReason ===
        "latest run was cancelled before it started") &&
    current.begunStatus === "completed" &&
    current.begunCompletedAt !== null &&
    thread.status === "waiting" &&
    thread.activeRunId === null &&
    thread.pendingRequestCount === 0 &&
    (thread.pendingQuestionRequestIds?.length ?? 0) === 0;

  const nothingNewSince = (
    current: NonNullable<Snapshot>,
    shownRunId: string | null
  ) =>
    (current.beforeCompactionRunId !== current.run_id &&
      shownRunId === current.beforeCompactionRunId) ||
    (current.begunStatus === "completed" && shownRunId === current.begunRunId);

  const atNewestRun = (
    current: Snapshot,
    thread: typeof ThreadView.Type
  ): typeof ThreadView.Type =>
    current !== null && nothingNewSince(current, thread.latestRunId)
      ? {
          ...thread,
          latestRunId: current.run_id,
          status: idle.has(thread.status) ? current.status : thread.status,
        }
      : thread;

  const fallbackReason = (row: Snapshot) =>
    row?.unknownRunStatus === 1
      ? "projection contains an unknown run status"
      : (row?.fallbackReason ?? "projection row or fields unavailable");

  const statusReleased = (
    wait: BackgroundWait | undefined,
    gate: Gate | undefined,
    current: Snapshot
  ) => (releasedBy(wait, gate) ? current?.status : undefined);

  const proveFallback = Effect.fn("T3Relay.proveFallback")(
    function* proveFallback({
      gate,
      projection: latest,
      quietMs,
      releasedAs,
      thread,
      wait,
    }: {
      readonly gate: Gate | undefined;
      readonly projection: typeof Projection.Type;
      readonly quietMs: number;
      readonly releasedAs: string | undefined;
      readonly thread: typeof ThreadView.Type;
      readonly wait: BackgroundWait | undefined;
    }) {
      const settled =
        releasedAs === undefined ? thread : { ...thread, status: releasedAs };

      const waiting = releasedAs === undefined ? wait : undefined;

      const proof = wakeCheck({
        now: yield* Clock.currentTimeMillis,
        projection: latest,
        quietMs,
        thread: settled,
        usedAt: yield* lastUsed(thread.threadId, latest),
      });

      if (proof === undefined) {
        if (gate !== undefined) {
          const reason = refusal(settled);

          yield* waiting === undefined
            ? gate.hold(reason, turnBound(reason))
            : gate.hold(
                waiting.label,
                waiting.releases === "never" ? undefined : "limit"
              );
        }

        return null;
      }

      return proof;
    }
  );

  const quietBehind = Effect.fn("T3Relay.quietBehind")(function* quietBehind(
    wait: BackgroundWait | undefined,
    gate: Gate | undefined,
    threadId: string,
    quietMs: number
  ) {
    if (wait?.releases !== "command" || gate?.pastCommandPatience !== true) {
      return quietMs;
    }

    const now = yield* Clock.currentTimeMillis;

    return (yield* personActiveSince(threadId, now - quietMs)) ? quietMs : 0;
  });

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

    const shown = yield* show(threadId, gate === undefined ? 90_000 : 15_000);

    const current = yield* wakeProjection(threadId);

    const thread = atNewestRun(current, shown);

    const latest = current ?? (yield* projection(threadId));

    if (latest === undefined || thread.threadId !== threadId) {
      return yield* new RelayFault({
        reason: "T3 thread show disagrees with the projection",
      });
    }

    if (row?.unknownRunStatus === 1 || fallbackBlocked(current)) {
      if (gate !== undefined) {
        yield* gate.hold(
          "projection busy, pending or unknown",
          onlyRunning(current) ? "turn" : undefined
        );
      }

      return null;
    }

    const wait = finishedBehindTasks(current, thread)
      ? taskWait(thread.pendingBackgroundTasks ?? [])
      : undefined;

    const releasedAs = statusReleased(wait, gate, current);

    if (
      gate !== undefined &&
      wait !== undefined &&
      wait.releases !== "never" &&
      wait.delegated !== true &&
      (yield* taskNeedsPerson(threadId))
    ) {
      yield* gate.hold(waitingOnPerson);

      return null;
    }

    return yield* proveFallback({
      gate,
      projection: latest,
      quietMs: yield* quietBehind(wait, gate, threadId, quietMs),
      releasedAs,
      thread,
      wait,
    });
  });

  const prove = Effect.fn("T3Relay.prove")(function* prove(
    threadId: string,
    quietMs: number,
    row: Snapshot,
    gate?: Gate
  ) {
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
        usedAt: yield* lastUsed(threadId, row),
      });

      if (proof === undefined && gate !== undefined) {
        const reason = refusal(row);

        yield* gate.hold(reason, turnBound(reason));
      }

      return proof ?? null;
    }

    return yield* fallback(threadId, quietMs, row, gate);
  });

  const quietFor = Effect.fn("T3Relay.quietFor")(function* quietFor(
    threadId: string,
    quietMs: number,
    unusedQuietMs?: number
  ) {
    if (unusedQuietMs === undefined || unusedQuietMs >= quietMs) {
      return quietMs;
    }

    const since = (yield* Clock.currentTimeMillis) - personGap;

    const used =
      (yield* personActiveSince(threadId, since)) ||
      (yield* personStoppedSince(threadId, since)) ||
      (yield* personLookedSince(threadId, since));

    return used || !(yield* visitsLogged()) ? quietMs : unusedQuietMs;
  });

  const check = Effect.fn("T3Relay.check")(function* check(
    threadId: string,
    quietMs: number,
    gate?: Gate
  ) {
    const row = yield* wakeProjection(threadId);

    if (gate === undefined) {
      const ungated: WakeProof | null = yield* prove(threadId, quietMs, row);

      return ungated;
    }

    if (row !== null && row.pendingRequestCount > 0) {
      yield* gate.hold(yield* requestCause(file, threadId));

      return null;
    }

    const person = yield* personHold(threadId, gate.person === true);

    if (person.hold !== undefined) {
      yield* gate.hold(person.hold);

      return null;
    }

    const proof = yield* prove(
      threadId,
      yield* quietFor(threadId, quietMs, gate.unusedQuietMs),
      row,
      gate
    );

    if (proof === null) {
      return null;
    }

    const accepted: WakeProof = { ...proof, pastStop: person.stopped };

    return accepted;
  });

  let outage = false;

  const post = Effect.fn("T3Relay.post")(function* post(
    threadId: string,
    text: string,
    flags: readonly string[] = []
  ) {
    const sent = yield* runCommand(
      [
        binary,
        "thread",
        "send",
        "--base-dir",
        base,
        "--json",
        ...flags,
        threadId,
        "-",
      ],
      new TextEncoder().encode(text),
      { captureStderrTail: true }
    ).pipe(
      Effect.catchIf(
        ({ neverStarted }) => neverStarted === true,
        () => Effect.succeed(null)
      )
    );

    if (sent === null || programMissing(sent, binary)) {
      yield* Effect.logWarning(
        "The T3 command could not start, so nothing was sent; holding mail for retry"
      );

      return "unavailable" as const;
    }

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
      return yield* new RelayFault({
        reason: `T3 acceptance is unknown (exit ${sent.code}; stderr: ${diagnosis(sent.stderrTail ?? "")})`,
      });
    }

    return { stdout: sent.stdout };
  });

  const save = Effect.fn("T3Relay.save")(function* save(
    threadId: string,
    text: string,
    begin: Effect.Effect<boolean, RelayFault> = Effect.succeed(true)
  ) {
    if (
      !(yield* savable(threadId)) ||
      (yield* readSupport()) !== true ||
      !(yield* savable(threadId))
    ) {
      return "blocked" as const;
    }

    if (!(yield* begin)) {
      return "changed" as const;
    }

    const sent = yield* post(threadId, text, ["--wake", "next"]);

    if (sent === null || sent === "unavailable") {
      return sent;
    }

    return yield* sameThread(
      yield* Schema.decodeEffect(SaveResult)(sent.stdout),
      threadId
    );
  });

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

    if (
      proof.pastStop !== true &&
      (yield* stoppedWithoutNewerRun(threadId).pipe(
        Effect.orElseSucceed(() => true)
      ))
    ) {
      return "stopped" as const;
    }

    const sent = yield* post(threadId, text);

    if (sent === null || sent === "unavailable") {
      return sent;
    }

    return yield* sameThread(
      yield* Schema.decodeEffect(SendResult)(sent.stdout),
      threadId
    );
  });

  return {
    acceptedRun,
    check,
    hookSession,
    mailSeen,
    openRequests,
    printedBy,
    projection,
    readBy,
    runningSince,
    save,
    savedMessage,
    saves,
    send,
    sideTask,
    tookAsAnswer,
    trace,
  };
};
