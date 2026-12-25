import { DatabaseSync } from "node:sqlite";

import * as Deadline from "@rat-king/mailbox-client/deadline";
import { recordedAsk } from "@rat-king/ratking-client/local-asks";
import { Inbox, isMessageId } from "@rat-king/ratking-client/ratking";
import { Clock, Config, Effect, Option, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { Usage } from "./faults.ts";
import { emit, refuse } from "./output.ts";
import { toggle, Wiring } from "./session.ts";
import { openJournalReadOnly } from "./t3-journal.ts";
import type { journal } from "./t3-journal.ts";
import { answerRef } from "./t3-view.ts";
import { local, t3Database } from "./t3-wake.ts";
import { t3Thread, threadSigner } from "./t3.ts";

const descriptions = {
  arrived:
    "The reply arrived, but I can't confirm it reached this thread's agent. Read the mailbox before asking again.",
  delivered: "The provider took the prompt containing the reply.",
  open: "No direct reply from the agent you asked was found.",
  unknown:
    "I couldn't tell whether they answered; check the mailbox before asking again.",
};

type Status = keyof typeof descriptions;

const codes = { arrived: 11, delivered: 0, open: 10, unknown: 12 };

export const statusExit = (
  status: Status,
  deadline: number | undefined,
  now: number
) => {
  if (deadline === undefined) {
    return codes[status];
  }

  return now >= deadline && status !== "delivered" ? 0 : 13;
};

const providerProof = `SELECT 1 FROM orchestration_v2_projection_messages m
  JOIN orchestration_v2_projection_run_attempts a ON a.thread_id = m.thread_id
  JOIN orchestration_v2_projection_runs r ON r.thread_id = a.thread_id AND r.run_id = a.run_id
  JOIN orchestration_v2_projection_provider_turns t ON t.thread_id = a.thread_id AND t.run_attempt_id = a.attempt_id
  WHERE m.thread_id = ? AND m.message_id = ? AND m.role = 'user'
    AND CASE WHEN ? IS NULL THEN EXISTS (
      SELECT 1 FROM json_each(a.payload_json, '$.contextMessageIds') WHERE value = m.message_id
    ) ELSE m.run_id = ? AND a.run_id = m.run_id END
    AND t.started_at IS NOT NULL AND t.status <> 'pending'
    AND json_extract(t.payload_json, '$.promptDropped') IS NOT 1
    AND (
      (r.status = 'completed' AND a.attempt_ordinal = (
        SELECT MAX(last.attempt_ordinal) FROM orchestration_v2_projection_run_attempts last
        WHERE last.run_id = a.run_id AND last.thread_id = a.thread_id))
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items i
        WHERE i.thread_id = m.thread_id AND i.provider_turn_id = t.provider_turn_id
          AND i.type IN ('assistant_message','reasoning','command_execution','dynamic_tool','file_change','web_search')
          AND unixepoch(json_extract(i.payload_json, '$.startedAt'), 'subsec') > unixepoch(m.created_at, 'subsec')
      )
    ) LIMIT 1`;

interface Reply {
  readonly messageId: string | null;
  readonly runId: string | null;
}

const delivered = (file: string, thread: string, replies: readonly Reply[]) =>
  local("Could not read T3 provider receipts", () => {
    const db = new DatabaseSync(file, { readOnly: true });

    try {
      const query = db.prepare(providerProof);

      return replies.every(
        ({ messageId, runId }) =>
          messageId !== null &&
          query.get(thread, messageId, runId, runId) !== undefined
      );
    } finally {
      db.close();
    }
  });

const tail = Effect.fn("AskStatus.tail")(function* tail(
  inbox: Pick<typeof Inbox.Service, "readPage">,
  cursor: number,
  id: string,
  did: string,
  indexed: ReadonlySet<string>
) {
  let beforeSeq: number | undefined;

  while (true) {
    const page = yield* inbox.readPage(
      beforeSeq === undefined
        ? { id: "", scope: "history" }
        : { beforeSeq, id: "", scope: "history" }
    );

    for (const item of page.messages) {
      const answer = answerRef(item.received);

      if (
        !item.invalidSignature &&
        !indexed.has(item.received.id) &&
        answer?.parent === id &&
        answer.signer === did
      ) {
        return "arrived" as const;
      }
    }

    if (
      page.unreadable.some(
        (item) => item.seq > cursor && item.senderDid === did
      )
    ) {
      return "unknown" as const;
    }

    const next = page.nextBeforeSeq;

    if (next === undefined || next <= cursor + 1) {
      return "open" as const;
    }

    if (beforeSeq !== undefined && next >= beforeSeq) {
      return "unknown" as const;
    }

    beforeSeq = next;
  }
});

export const checkAnswer = Effect.fn("AskStatus.checkAnswer")(
  function* checkAnswer(
    receipts: Pick<ReturnType<typeof journal>, "cursor" | "answers">,
    inbox: Pick<typeof Inbox.Service, "readPage">,
    thread: string,
    name: string,
    file: string,
    ask: { readonly id: string; readonly did: string; readonly sentAt: number },
    noteEarlier: Effect.Effect<void> = Effect.void
  ) {
    const cursor = yield* receipts.cursor(name);
    const { replies, since } = yield* receipts.answers(name, ask.id, ask.did);

    if (ask.sentAt < since) {
      return "unknown" as const;
    }

    if (replies.length > 0) {
      if (
        replies.some((row) => row.messageId === null) ||
        !(yield* delivered(file, thread, replies))
      ) {
        return "arrived" as const;
      }

      yield* noteEarlier;
    }

    const indexed = new Set(replies.map((row) => row.mailId));
    const latest = yield* tail(inbox, cursor, ask.id, ask.did, indexed);

    return latest === "open" && indexed.size > 0
      ? ("delivered" as const)
      : latest;
  }
);

const inspect = Effect.fn("AskStatus.inspect")(function* inspect(
  id: string,
  noteEarlier: Effect.Effect<void>
) {
  const thread = yield* t3Thread;

  if (Option.isNone(thread) || !isMessageId(id)) {
    return "unknown" as const;
  }

  const name = yield* threadSigner(thread.value, Option.none(), false);
  const path = yield* Path.Path;
  const home = yield* Config.NonEmptyString("HOME");
  const ask = yield* recordedAsk(name, id);

  if (ask === undefined) {
    return "unknown" as const;
  }

  const inbox = yield* Inbox;
  yield* inbox.attach(name);

  if (!(yield* inbox.sentBySelf(id))) {
    return "unknown" as const;
  }

  const receipts = yield* openJournalReadOnly(
    path.join(home, ".local/state/ratking-t3-relay")
  );

  return yield* checkAnswer(
    receipts,
    inbox,
    thread.value,
    name,
    yield* t3Database,
    ask,
    noteEarlier
  );
});

export const boundedStatus = <E, R>(
  read: (noteEarlier: Effect.Effect<void>) => Effect.Effect<Status, E, R>
) =>
  Effect.gen(function* checkWithinBudget() {
    let earlier = false;

    const noteEarlier = Effect.sync(() => {
      earlier = true;
    });

    const status = yield* Effect.suspend(() => read(noteEarlier)).pipe(
      Deadline.timeoutOrElse({
        duration: "8 seconds",
        orElse: () => Effect.succeed("unknown" as const),
      }),
      Effect.catchCause(() => Effect.succeed("unknown" as const))
    );

    const line =
      status === "unknown" && earlier
        ? "An earlier answer reached this thread, but I couldn't check for a newer one. Read the mailbox before asking again."
        : descriptions[status];

    return { line, status };
  });

export const lookupStatus = (id: string) =>
  boundedStatus((noteEarlier) =>
    Effect.gen(function* lookup() {
      return yield* inspect(id, noteEarlier).pipe(
        Effect.provide(yield* Wiring),
        Effect.scoped
      );
    })
  );

export const askStatusCommand = Command.make(
  "ask-status",
  {
    id: Argument.String("id"),
    json: toggle("json"),
    overdueBy: Flag.String("overdue-by").pipe(Flag.optional),
  },
  (args) =>
    Effect.gen(function* runStatus() {
      let deadline: number | undefined;

      if (Option.isSome(args.overdueBy)) {
        const raw = args.overdueBy.value;
        deadline = Date.parse(raw);

        if (
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(
            raw
          ) ||
          !Number.isFinite(deadline)
        ) {
          return yield* refuse(
            args.json,
            "ask-status",
            { as: "<thread>" },
            new Usage({
              accepted: "ISO time with Z or an offset",
              fix: "Use --overdue-by 2027-01-01T08:30:00-08:00",
              reason: "Missing or invalid time zone or deadline",
            })
          );
        }
      }

      const { line, status } = yield* lookupStatus(args.id);
      const now = yield* Clock.currentTimeMillis;
      yield* emit(args.json, "ask-status", {
        document: { line, status },
        lines: [line],
      });

      return yield* Effect.sync(() => {
        process.exitCode = statusExit(status, deadline, now);
      });
    })
).pipe(
  Command.withDescription(
    "Check a T3 ask. Exit 0 on provider delivery, or with --overdue-by <zoned time>, once due unless delivered, including unknown."
  )
);
