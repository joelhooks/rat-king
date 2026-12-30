import {
  InvalidRecord,
  recordSummary,
  validateRecord,
} from "@rat-king/ratking-client/agentgraph";
import { sendingOptions } from "@rat-king/ratking-client/compose";
import { requireDeskEncryption } from "@rat-king/ratking-client/desk-encrypt";
import { hostReaderRunning } from "@rat-king/ratking-client/host-reader";
import {
  dismissAsk,
  dismissHelp,
  localPending,
} from "@rat-king/ratking-client/local-asks";
import { Ask } from "@rat-king/ratking-client/operations";
import {
  outboxStatusLine,
  outboxNotices,
} from "@rat-king/ratking-client/outbox-view";
import type { Queued } from "@rat-king/ratking-client/queued";
import type {
  AskOptions,
  Attached,
  Delivered,
  SendOptions,
} from "@rat-king/ratking-client/ratking";
import {
  Inbox,
  RatKing,
  recipientWarningLines,
} from "@rat-king/ratking-client/ratking";
import { recordSent } from "@rat-king/ratking-client/sent";
import { realId } from "@rat-king/ratking-client/shared-id";
import { withSummaryLead } from "@rat-king/ratking-client/summary";
import { deadLetter } from "@rat-king/ratking-client/t3-dead-letter";
import { askGuidance } from "@rat-king/ratking-client/t3-serving";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { threadOf } from "./entries.ts";
import { Usage } from "./faults.ts";
import { locateReply } from "./inbox.ts";
import { refuse, withField } from "./output.ts";
import type { Report } from "./output.ts";
import {
  pendingLines,
  queuedLines,
  recipientsOf,
  replyDocument,
  replyLines,
  sentLine,
  short,
} from "./render.ts";
import { commonFlags, groundOf, peeking, sending, toggle } from "./session.ts";
import { t3Thread } from "./t3.ts";

const replyMailboxLine = (name: string, as: Option.Option<string>) =>
  `Replies go to ${name}: ratking inbox${Option.isSome(as) ? ` --as ${name}` : ""}`;

export const ALLOW_SECRET_HELP =
  "Deliberately send a credential, sealed. Requires --encrypt; the use is logged without the value, but CLI thread history can retain the plaintext. Prefer a secret reference (its secret-store name, sc fetch).";

const allowSecretFlag = toggle("allow-secret").pipe(
  Flag.withDescription(ALLOW_SECRET_HELP)
);

const usage = (reason: string, fix: string) =>
  new Usage({
    accepted: "exactly one of --body or --record with --type",
    fix,
    reason,
  });

const readBody = Effect.fn("RatkingCli.readBody")(function* readBody(
  body: string
) {
  if (body !== "-") {
    return body;
  }

  return yield* Stdio.Stdio.use((stdio) =>
    stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)
  ).pipe(
    Effect.mapError(() =>
      usage(
        "Could not read the body from stdin",
        'echo "text" | ratking send --to <name> --body -'
      )
    )
  );
});

const deliveredDocument = (delivered: Delivered) => {
  const receipt = withField(
    withField(
      {
        id: delivered.id,
        recipients: recipientsOf(delivered),
        seq: delivered.seq,
        to: delivered.to,
      },
      "presence",
      delivered.presence
    ),
    "resolvedTo",
    delivered.resolvedTo
  );

  return withField(
    withField(
      withField(receipt, "directoryUnchecked", delivered.directoryUnchecked),
      "droppedCc",
      delivered.droppedCc
    ),
    "sealed",
    delivered.sealed
  );
};

const queuedReport = (verb: string) => (queued: Queued) =>
  Clock.currentTimeMillis.pipe(
    Effect.map(
      (now) =>
        ({
          document: {
            queued: withField(
              {
                deliverBy: queued.deliverBy,
                id: queued.id,
                outbox: queued.outbox,
                to: queued.to,
              },
              "sealed",
              queued.sealed
            ),
          },
          lines: queuedLines(verb, queued, now),
        }) satisfies Report
    )
  );

const deliveryNotes = (delivered: Delivered) => [
  ...recipientWarningLines(delivered),
  ...(delivered.presence === undefined ? [] : [delivered.presence]),
  ...recipientsOf(delivered).flatMap(({ name, unread }) =>
    unread === undefined ? [] : [`${name}: ${unread}`]
  ),
];

const messageText = Effect.fn("RatkingCli.messageText")(function* messageText(
  body: Option.Option<string>
) {
  if (Option.isNone(body)) {
    return yield* usage(
      "Missing --body",
      'ratking send --to <name> --summary "..." --body "..."'
    );
  }

  return yield* readBody(body.value);
});

const preflightBody = (
  body: Option.Option<string>,
  target: string | undefined
) =>
  target?.trim() === ""
    ? Effect.fail(usage("Missing destination", "Supply a Rat King name"))
    : messageText(body);

const prepareRecord = Effect.fn("RatkingCli.prepareRecord")(
  function* prepareRecord(recordFile: string, type: string) {
    const fs = yield* FileSystem.FileSystem;

    const raw = yield* fs
      .readFileString(recordFile)
      .pipe(
        Effect.mapError(() =>
          usage(
            "record: supply a readable JSON file",
            "ratking send --to <name> --record <file.json> --type <nsid>"
          )
        )
      );

    const json = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Json)
    )(raw).pipe(
      Effect.mapError(
        () => new InvalidRecord({ reason: "record: supply valid JSON" })
      )
    );

    const value = yield* validateRecord(type, json);

    return value;
  }
);

interface SendInput {
  readonly body: Option.Option<string>;
  readonly encrypt: boolean;
  readonly record: Option.Option<string>;
  readonly type: Option.Option<string>;
  readonly to: string;
}

const preflightSend = Effect.fn("RatkingCli.preflightSend")(
  function* preflightSend(args: SendInput) {
    if (
      args.to.trim() === "" ||
      Option.isSome(args.body) === Option.isSome(args.record) ||
      Option.isSome(args.type) !== Option.isSome(args.record)
    ) {
      return yield* usage(
        "Invalid destination or body/record flags",
        'ratking send --to <name> --body "..."'
      );
    }

    if (Option.isSome(args.record) && Option.isSome(args.type)) {
      const value = yield* prepareRecord(args.record.value, args.type.value);

      yield* requireDeskEncryption(value.$type, args.encrypt);

      return { kind: "record" as const, value };
    }

    return {
      kind: "message" as const,
      text: yield* messageText(args.body),
    };
  }
);

type PreparedSend = Effect.Success<ReturnType<typeof preflightSend>>;

export const sendCommand = Command.make(
  "send",
  {
    ...commonFlags,
    allowSecret: allowSecretFlag,
    body: Flag.String("body").pipe(Flag.optional),
    cc: Flag.String("cc").pipe(Flag.atLeast(0)),
    ccOnPurpose: toggle("cc-on-purpose"),
    encrypt: toggle("encrypt"),
    quiet: toggle("quiet"),
    record: Flag.String("record").pipe(Flag.optional),
    summary: Flag.String("summary").pipe(Flag.optional),
    to: Flag.String("to"),
    type: Flag.String("type").pipe(Flag.optional),
  },
  (args) => {
    const deliverVia =
      (relay: boolean) => (me: Attached, prepared: PreparedSend) =>
        Effect.gen(function* send() {
          const ratking = yield* RatKing;
          const queue = !relay && (yield* hostReaderRunning(me.name));

          const { clamp, options } = sendingOptions({
            allowSecret: args.allowSecret ? true : undefined,
            ccOnPurpose: args.ccOnPurpose ? true : undefined,
            encrypt: args.encrypt ? true : undefined,
            quiet: args.quiet ? true : undefined,
            summary: Option.getOrUndefined(args.summary),
          });

          const withCc: SendOptions = { ...options, cc: args.cc, queue };

          const text =
            prepared.kind === "message"
              ? (withSummaryLead(clamp?.full, prepared.text) ?? "")
              : "";

          const delivered = yield* prepared.kind === "message"
            ? ratking.send(args.to.trim(), text, withCc)
            : ratking.send(args.to.trim(), JSON.stringify(prepared.value), {
                ...withCc,
                kind: "data",
                summary: Option.getOrElse(args.summary, () =>
                  recordSummary(prepared.value)
                ),
              });

          yield* recordSent({
            body: text,
            from: me.name,
            id: delivered.id,
            seq: delivered.seq,
            summary: Option.getOrElse(args.summary, () => text),
            thread: delivered.id,
            to: delivered.to,
          });

          return {
            document: withField(
              withField(
                { delivered: deliveredDocument(delivered) },
                "hint",
                delivered.hint
              ),
              "note",
              clamp?.note
            ),
            lines: [
              sentLine("sent", delivered),
              ...deliveryNotes(delivered),
              ...(delivered.hint === undefined ? [] : [delivered.hint]),
              ...(clamp === undefined ? [] : [clamp.note]),
            ],
          } satisfies Report;
        }).pipe(Effect.catchTag("Queued", queuedReport("queued for")));

    return Effect.gen(function* sendFromThreadOrShell() {
      const thread = yield* t3Thread;

      if (Option.isNone(thread)) {
        return yield* sending(
          "send",
          args,
          preflightSend(args),
          deliverVia(false)
        );
      }

      const prepared = yield* Effect.result(preflightSend(args));

      if (Result.isFailure(prepared)) {
        return yield* refuse(
          args.json,
          "send",
          yield* groundOf(args),
          prepared.failure
        );
      }

      const payload = prepared.success;

      return yield* sending(
        "send",
        args,
        Effect.succeed(payload),
        deliverVia(true),
        undefined,
        (fault) =>
          deadLetter(
            {
              body:
                payload.kind === "message"
                  ? payload.text
                  : JSON.stringify(payload.value),
              cc: args.cc,
              ccOnPurpose: args.ccOnPurpose,
              encrypt: args.encrypt,
              kind: payload.kind,
              quiet: args.quiet,
              secretOverride: args.allowSecret,
              summary: Option.getOrUndefined(args.summary),
              thread: thread.value,
              to: args.to.trim(),
            },
            fault
          )
      );
    });
  }
).pipe(
  Command.withDescription(
    "Send a message or an agent-graph record. Signs with the name's key; never takes the lease."
  )
);

export const askCommand = Command.make(
  Ask.name,
  {
    ...commonFlags,
    allowSecret: allowSecretFlag,
    body: Flag.String("body").pipe(Flag.optional),
    cc: Flag.String("cc").pipe(Flag.atLeast(0)),
    ccOnPurpose: toggle("cc-on-purpose"),
    dueBy: Flag.Int("due-by").pipe(Flag.optional),
    encrypt: toggle("encrypt"),
    quiet: toggle("quiet"),
    summary: Flag.String("summary").pipe(Flag.optional),
    timeout: Flag.Int("timeout").pipe(Flag.withDefault(600)),
    to: Flag.String("to"),
    wait: toggle("wait"),
  },
  (args) =>
    sending(
      Ask.name,
      args,
      preflightBody(args.body, args.to),
      (me, text) =>
        Effect.gen(function* ask() {
          const ratking = yield* RatKing;

          const { clamp, options } = sendingOptions({
            allowSecret: args.allowSecret ? true : undefined,
            ccOnPurpose: args.ccOnPurpose ? true : undefined,
            encrypt: args.encrypt ? true : undefined,
            quiet: args.quiet ? true : undefined,
            summary: Option.getOrUndefined(args.summary),
          });

          const message = withSummaryLead(clamp?.full, text) ?? "";

          const asking: AskOptions = {
            ...options,
            cc: args.cc,
            queue: yield* hostReaderRunning(me.name),
          };

          const { delivered, reply } = yield* Ask.invoke(
            ratking,
            args.to.trim(),
            message,
            asking,
            {
              dueBy: Option.getOrUndefined(args.dueBy),
              wait: args.wait ? true : undefined,
            },
            args.wait ? `${args.timeout} seconds` : undefined
          );

          yield* recordSent({
            body: message,
            from: me.name,
            id: delivered.id,
            seq: delivered.seq,
            summary: Option.getOrElse(args.summary, () => message),
            thread: delivered.id,
            to: delivered.to,
          });

          const instruction =
            reply === undefined
              ? yield* askGuidance(
                  me.name,
                  Option.getOrUndefined(yield* t3Thread)
                )
              : undefined;

          return {
            document: withField(
              withField(
                {
                  delivered: deliveredDocument(delivered),
                  replyMailbox: me.name,
                },
                "instruction",
                instruction
              ),
              "reply",
              reply === undefined ? undefined : replyDocument(reply)
            ),
            lines:
              reply === undefined
                ? [
                    sentLine("asked", delivered),
                    ...deliveryNotes(delivered),
                    instruction ?? replyMailboxLine(me.name, args.as),
                  ]
                : [
                    sentLine("asked", delivered),
                    ...deliveryNotes(delivered),
                    replyMailboxLine(me.name, args.as),
                    ...replyLines(reply),
                  ],
          } satisfies Report;
        }).pipe(Effect.catchTag("Queued", queuedReport("ask queued for"))),
      args.wait
        ? Math.min(600_000, Math.max(1, args.timeout * 1000))
        : undefined
    )
).pipe(
  Command.withDescription(
    "Ask and return at once; the reply arrives as mail. --wait blocks for it. Never takes the lease."
  )
);

export const replyCommand = Command.make(
  "reply",
  {
    ...commonFlags,
    allowSecret: allowSecretFlag,
    body: Flag.String("body").pipe(Flag.optional),
    cc: Flag.String("cc").pipe(Flag.atLeast(0)),
    ccOnPurpose: toggle("cc-on-purpose"),
    encrypt: toggle("encrypt"),
    id: Argument.String("id"),
    onlySender: toggle("only-sender"),
    quiet: toggle("quiet"),
    summary: Flag.String("summary").pipe(Flag.optional),
    to: Flag.String("to").pipe(Flag.optional),
  },
  (args) =>
    sending(
      "reply",
      args,
      preflightBody(args.body, Option.getOrUndefined(args.to)),
      (me, text) =>
        Effect.gen(function* reply() {
          const ratking = yield* RatKing;

          const { clamp, options } = sendingOptions({
            allowSecret: args.allowSecret ? true : undefined,
            ccOnPurpose: args.ccOnPurpose ? true : undefined,
            encrypt: args.encrypt ? true : undefined,
            quiet: args.quiet ? true : undefined,
            summary: Option.getOrUndefined(args.summary),
          });

          const message = withSummaryLead(clamp?.full, text) ?? "";

          const to = Option.getOrUndefined(args.to);
          const { received } = yield* locateReply(args.id, to);
          const parent = realId(received);

          const delivered = yield* ratking.reply(parent, message, {
            ...options,
            cc: args.cc,
            queue: yield* hostReaderRunning(me.name),
            replyAll: !args.onlySender,
            senderDid: received.did,
            to,
          });

          yield* recordSent({
            body: message,
            from: me.name,
            id: delivered.id,
            replyTo: parent,
            seq: delivered.seq,
            summary: Option.getOrElse(args.summary, () => message),
            thread: threadOf(received),
            to: delivered.to,
          });

          return {
            document: withField(
              {
                delivered: deliveredDocument(delivered),
                replyMailbox: me.name,
                replyTo: parent,
              },
              "hint",
              delivered.hint
            ),
            lines: [
              `${sentLine("replied", delivered)} · to ${short(parent)}`,
              ...deliveryNotes(delivered),
              ...(delivered.hint === undefined ? [] : [delivered.hint]),
              replyMailboxLine(me.name, args.as),
            ],
          } satisfies Report;
        }).pipe(Effect.catchTag("Queued", queuedReport("reply queued for")))
    )
).pipe(
  Command.withDescription(
    "Reply by id to the thread unless --only-sender. --to must name the sender or relay. Use --cc for a quiet copy or send to wake someone else. Never takes the lease."
  )
);

export const dismissCommand = Command.make(
  "dismiss",
  {
    ...commonFlags,
    id: Argument.String("id").pipe(Argument.variadic({ min: 1 })),
  },
  (args) =>
    peeking("dismiss", args, (me) =>
      Effect.gen(function* dismiss() {
        const document = yield* dismissAsk(
          me,
          yield* Inbox,
          yield* RatKing,
          args.id
        );

        return {
          document,
          lines: [
            `Dismissed ${args.id.join(", ")} locally. The asker isn't told. If they're waiting, reply instead.`,
          ],
        };
      })
    )
).pipe(Command.withDescription(dismissHelp));

export const pendingCommand = Command.make("pending", commonFlags, (args) =>
  peeking("pending", args, (me) =>
    Effect.gen(function* pending() {
      const inbox = yield* Inbox;
      const ratking = yield* RatKing;

      const {
        pending: asks,
        omitted,
        notices,
        unreadable,
      } = yield* localPending(me, inbox, ratking);

      const flushed = yield* ratking.flush.pipe(Effect.option);

      const status = yield* ratking.status;
      const { outbox } = status;
      const now = yield* Clock.currentTimeMillis;

      return {
        document: {
          asks: asks.map((ask) => ({
            id: ask.id,
            notice: ask.notice ?? null,
            outbound: ask.outbound !== undefined,
            party: ask.outbound === undefined ? ask.from : ask.outbound.to,
            preview: ask.preview,
          })),
          notices,
          omitted,
          outbox: {
            failed: outbox?.failed ?? 0,
            oldestAt: Option.getOrNull(
              outbox?.oldestAt ?? Option.none<number>()
            ),
            queued: outbox?.queued ?? 0,
            receiptRepairs: outbox?.receiptRepairs ?? 0,
            unreadable: status.outboxUnreadable ?? null,
          },
          unreadable,
        },
        lines: [
          ...Option.match(flushed, {
            onNone: () => [],
            onSome: outboxNotices,
          }),
          ...Option.toArray(outboxStatusLine(status, now)),
          ...pendingLines(asks),
          ...notices,
        ],
      } satisfies Report;
    })
  )
).pipe(
  Command.withDescription(
    "List unanswered inbound asks and open outbound asks. Peeks; acks nothing."
  )
);
