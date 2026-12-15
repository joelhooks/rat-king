import * as Deadline from "@rat-king/mailbox-client/deadline";
import {
  AskFailed,
  Inbox,
  isMessageId,
} from "@rat-king/ratking-client/ratking";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import type { ReceivedMail } from "@rat-king/ratking-client/received-mail";
import { Console, Effect, Option, Result, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { entryDocument, threadOf } from "./entries.ts";
import { exportCommand } from "./envelope.ts";
import { withField } from "./output.ts";
import type { Report } from "./output.ts";
import { inboxLine, oneLine, readLines, short } from "./render.ts";
import { sentBy } from "./sent.ts";
import { commonFlags, named, peeking, toggle } from "./session.ts";

const HISTORY_PAGE_CAP = 32;

const HISTORY_DEADLINE = "60 seconds";

const searched = (pages: number) =>
  `searched ${pages} ${pages === 1 ? "page" : "pages"}`;

const notFound = (id: string, pages: number) =>
  new AskFailed({
    code: "NoSuchMessage",
    reason: `No message ${id} in this mailbox (${searched(pages)})`,
  });

const ambiguous = (id: string, ids: readonly string[]) =>
  new AskFailed({
    code: "AmbiguousId",
    reason: `${id} matches ${ids.length} messages: ${ids.map(short).join(", ")}. Use more characters`,
  });

export const locate = Effect.fn("RatkingCli.locate")(function* locate(
  id: string
) {
  const inbox = yield* Inbox;

  let pages = 0;

  let throughSeq = 0;

  const incomplete = () =>
    new AskFailed({
      code: "SearchIncomplete",
      reason: `Could not confirm message ${id}: ${searched(pages)} throughSeq ${throughSeq}; the search did not reach the end. Continue with ratking inbox --all --after ${throughSeq}`,
    });

  return yield* Effect.gen(function* search() {
    const recent = yield* inbox.peek();

    const unread = recent.messages.find((entry) => entry.received.id === id);

    if (unread !== undefined) {
      return { entry: unread, history: recent.messages };
    }

    const history: Peeked[] = [];

    while (pages < HISTORY_PAGE_CAP) {
      const page = yield* inbox.peek({ afterSeq: throughSeq, all: true });

      pages += 1;

      ({ throughSeq } = page);

      history.push(...page.messages);

      const exact = page.messages.find((entry) => entry.received.id === id);

      if (exact !== undefined) {
        return { entry: exact, history };
      }

      if (page.hasMore !== true) {
        const found = history.filter((entry) =>
          entry.received.id.startsWith(id)
        );

        if (found.length > 1) {
          return yield* ambiguous(
            id,
            found.map((entry) => entry.received.id)
          );
        }

        const [entry] = found;

        return entry === undefined
          ? yield* notFound(id, pages)
          : { entry, history };
      }
    }

    return yield* incomplete();
  }).pipe(
    Effect.timeoutOrElse({
      duration: HISTORY_DEADLINE,
      orElse: () => Effect.fail(incomplete()),
    })
  );
});

export const inboxCommand = Command.make(
  "inbox",
  {
    ...commonFlags,
    after: Flag.Int("after").pipe(Flag.optional),
    all: toggle("all"),
    hold: toggle("hold"),
  },
  (args) =>
    named(
      "inbox",
      args,
      (me) =>
        Effect.gen(function* listInbox() {
          const inbox = yield* Inbox;

          if (args.hold) {
            const held: Peeked[] = [];

            yield* inbox.hold(
              (entry, ack) =>
                Effect.gen(function* shown() {
                  held.push(entry);

                  if (!args.json) {
                    yield* Console.log(inboxLine(entry));
                  }

                  yield* ack;
                }),
              withField(
                { session: `cli-${process.pid}` },
                "afterSeq",
                Option.getOrUndefined(args.after)
              )
            );

            return {
              document: { held: held.map(entryDocument), name: me.name },
              lines: [
                `🐀 held ${me.name} · ${held.length} delivered and acked`,
              ],
            } satisfies Report;
          }

          const peeked = yield* inbox.peek(
            withField(
              { all: args.all },
              "afterSeq",
              Option.getOrUndefined(args.after)
            )
          );

          return {
            document: {
              hasMore: peeked.hasMore === true,
              messages: peeked.messages.map(entryDocument),
              name: me.name,
              throughSeq: peeked.throughSeq,
              unreadable: peeked.unreadable,
            },
            lines: [
              `🐀 inbox ${me.name} · ${peeked.messages.length} ${args.all ? "messages" : "unread"}${peeked.unreadable.length === 0 ? "" : ` · ${peeked.unreadable.length} unreadable`}`,
              ...peeked.messages.map(inboxLine),
              ...(peeked.hasMore === true
                ? [
                    `More events remain; continue with --after ${peeked.throughSeq}`,
                  ]
                : []),
            ],
          } satisfies Report;
        }),
      Deadline.OPERATION_MS,
      args.hold ? "hold" : "peek"
    )
).pipe(
  Command.withDescription(
    "List unsettled mail. Peeks and never acks while another reader holds the lease; --hold alone takes the lease, delivers, acks, and refuses LeaseHeld if a live holder exists. inbox export saves one admitted envelope for ratking envelope verify."
  ),
  Command.withSubcommands([exportCommand])
);

export const locateRead = Effect.fn("RatkingCli.locateRead")(
  function* locateRead(id: string) {
    const inbox = yield* Inbox;

    const exact = isMessageId(id);

    let pages = 0;

    let beforeSeq: number | undefined;

    const incomplete = (why: string) =>
      new AskFailed({
        code: "SearchIncomplete",
        reason: `Could not confirm message ${id}: ${searched(pages)}${beforeSeq === undefined ? "" : ` beforeSeq ${beforeSeq}`}; ${why}${exact ? "" : ". Use the full message ID for fast lookup"}`,
      });

    return yield* Effect.gen(function* readMailbox() {
      if (exact) {
        const unread = yield* inbox.readPage({ id, scope: "unread" });

        const [entry] = unread.messages;

        if (entry !== undefined) {
          return entry;
        }
      }

      let unreadable = false;

      let found: Peeked | undefined;

      while (pages < HISTORY_PAGE_CAP) {
        const page = yield* inbox.readPage({
          id,
          scope: "history",
          ...(beforeSeq === undefined ? undefined : { beforeSeq }),
        });

        pages += 1;

        if (page.matchedId !== undefined && page.matchedId !== id) {
          return yield* incomplete("the mailbox confirmed a different ID");
        }

        const ids = [
          ...page.messages.map(({ received }) => received.id),
          ...page.unreadable.map((entry) => entry.id),
        ];

        if (found !== undefined) {
          ids.push(found.received.id);
        }

        if (ids.length > 1 && (page.matchedId === id || !exact)) {
          return yield* ambiguous(id, ids);
        }

        const [entry] = page.messages;

        found ??= entry;

        if (exact && found !== undefined) {
          return found;
        }

        unreadable ||= page.unreadable.length > 0;

        const next = page.nextBeforeSeq;

        if (next === undefined) {
          if (unreadable) {
            return yield* incomplete(
              "a matching message could not be verified"
            );
          }

          return found ?? (yield* notFound(id, pages));
        }

        if (beforeSeq !== undefined && next >= beforeSeq) {
          return yield* incomplete("the mailbox cursor did not move backwards");
        }

        beforeSeq = next;
      }

      return yield* incomplete("older pages remain");
    }).pipe(
      Effect.timeoutOrElse({
        duration: HISTORY_DEADLINE,
        orElse: () => Effect.fail(incomplete("the lookup deadline expired")),
      })
    );
  }
);

const readEntry = (
  id: string,
  saved: Option.Option<ReceivedMail>,
  warning: string | undefined
) =>
  Effect.gen(function* readLatest() {
    if (Option.isSome(saved) && saved.value.acked !== false) {
      return { ...saved.value, state: "acked" };
    }

    return yield* locateRead(id).pipe(
      Effect.map((entry) =>
        Option.isSome(saved) && saved.value.ackOutcome !== undefined
          ? { ...entry, ackOutcome: saved.value.ackOutcome }
          : entry
      ),
      Effect.catchIf(
        (error) =>
          Schema.is(AskFailed)(error) && error.code === "NoSuchMessage",
        (error) =>
          Option.isSome(saved)
            ? Effect.succeed({
                ...saved.value,
                state: saved.value.ackOutcome ?? "unknown",
              })
            : Effect.fail(
                new AskFailed({
                  code: "NoSuchMessage",
                  reason: `${error.reason}; ${warning ?? "if shown earlier, it may have expired from the local journal"}`,
                })
              )
      )
    );
  });

export const readCommand = Command.make(
  "read",
  { ...commonFlags, id: Argument.String("id") },
  (args) =>
    peeking("read", args, () =>
      Effect.gen(function* read() {
        const inbox = yield* Inbox;
        const local = yield* inbox.readReceived(args.id).pipe(Effect.result);

        const warning = Result.isFailure(local)
          ? local.failure.reason
          : undefined;

        const saved = Result.isSuccess(local) ? local.success : Option.none();

        const entry = yield* readEntry(args.id, saved, warning);

        return {
          document: withField(
            { message: entryDocument(entry) },
            "warning",
            warning
          ),
          lines:
            warning === undefined
              ? readLines(entry)
              : [warning, ...readLines(entry)],
        } satisfies Report;
      })
    )
).pipe(
  Command.withDescription(
    "Show one message in full by id or id prefix. Peeks; acks nothing."
  )
);

export const threadCommand = Command.make(
  "thread",
  { ...commonFlags, id: Argument.String("id") },
  (args) =>
    peeking("thread", args, (me) =>
      Effect.gen(function* thread() {
        const { entry, history } = yield* locate(args.id);
        const root = threadOf(entry.received);

        const members = history.filter(
          (candidate) => threadOf(candidate.received) === root
        );

        const mine = (yield* sentBy(me.name)).filter(
          (record) => record.thread === root
        );

        const ordered = [
          ...members.map((member) => ({
            document: entryDocument(member),
            id: member.received.id,
            lines: readLines(member),
          })),
          ...mine.map((record) => ({
            document: { ...record, direction: "sent" },
            id: record.id,
            lines: [
              `🐀 sent ${record.to} · ${short(record.id)} · ${oneLine(record.summary, 72)}`,
              "",
              record.body,
            ],
          })),
        ].toSorted((left, right) => left.id.localeCompare(right.id));

        return {
          document: {
            messages: ordered.map((item) => item.document),
            thread: root,
          },
          lines: [
            `🐀 thread ${short(root)} · ${ordered.length} messages`,
            ...ordered.flatMap((item) => ["", ...item.lines]),
          ],
        } satisfies Report;
      })
    )
).pipe(
  Command.withDescription(
    "Show every message on the thread of an id, oldest first. Peeks; acks nothing."
  )
);
