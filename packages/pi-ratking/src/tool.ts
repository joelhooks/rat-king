import type * as Prefs from "@rat-king/lexicon/attention.prefs";
import { recordType } from "@rat-king/mailbox-client";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import {
  invalidRecordText,
  recordSummary,
  validateRecord,
} from "@rat-king/ratking-client/agentgraph";
import { askAge } from "@rat-king/ratking-client/asks";
import { filterTrace, Verdicts } from "@rat-king/ratking-client/attend";
import type {
  Arrival,
  FilterTrace,
  RuleTrace,
  Verdict,
} from "@rat-king/ratking-client/attend";
import {
  decimalPreferences,
  FilterInput,
  filterRules,
  filterLines,
} from "@rat-king/ratking-client/attention";
import { ccRefusalPrompt } from "@rat-king/ratking-client/cc-lint";
import { sendingOptions } from "@rat-king/ratking-client/compose";
import { Settings } from "@rat-king/ratking-client/config";
import type { NotConfigured } from "@rat-king/ratking-client/config";
import { recipientLines } from "@rat-king/ratking-client/delivery";
import type { RecipientLevelValue } from "@rat-king/ratking-client/delivery";
import {
  deskRecordNeedsEncryptText,
  requireDeskEncryption,
} from "@rat-king/ratking-client/desk-encrypt";
import { listView, rolesView } from "@rat-king/ratking-client/directory-view";
import type { QuietAsk } from "@rat-king/ratking-client/errors";
import { IssuerError } from "@rat-king/ratking-client/issuer";
import { Ask, Whoami } from "@rat-king/ratking-client/operations";
import { outboxStatusLine } from "@rat-king/ratking-client/outbox-view";
import { LexiconRecord } from "@rat-king/ratking-client/payload";
import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { literalPrompt } from "@rat-king/ratking-client/prompt";
import { backupNotice, queuedText } from "@rat-king/ratking-client/queued";
import type { Queued } from "@rat-king/ratking-client/queued";
import {
  RatKing,
  ClaimOutcome,
  Inbox,
  ReaderControl,
  ReaderState,
  recipientWarningLines,
  SendPhase,
} from "@rat-king/ratking-client/ratking";
import type {
  AskOptions,
  Delivered,
  NotDelivered,
  SendOptions,
  Status,
} from "@rat-king/ratking-client/ratking";
import {
  sealedFacts,
  sealedSentence,
} from "@rat-king/ratking-client/sealed-text";
import {
  findSecret,
  secretRefusalPrompt,
} from "@rat-king/ratking-client/secret-guard";
import { senderText } from "@rat-king/ratking-client/sender-text";
import {
  oneEach,
  refParts,
  sharedReason,
} from "@rat-king/ratking-client/shared-id";
import { flatText, letterText } from "@rat-king/ratking-client/stranger-text";
import { withSummaryLead } from "@rat-king/ratking-client/summary";
import { ThreadControl } from "@rat-king/ratking-client/thread-routing";
import {
  Clock,
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
} from "effect";
import type { Duration } from "effect";
import type { PlatformError } from "effect/PlatformError";

import {
  DirectoryStatus,
  directoryPage,
  directorySearch,
} from "./directory-page.ts";
import { checkSuccessor } from "./successor.ts";
import type { SuccessorCheckError } from "./successor.ts";

export const Action = Schema.Literals([
  "attention",
  "filter",
  "list",
  "list-cwd",
  "send",
  "record",
  Ask.name,
  "handover",
  "reply",
  "read",
  "pending",
  "handled",
  Whoami.piAction,
  "cancel",
  "claim",
  "connect",
  "retire",
  "thread-claim",
  "thread-release",
  "thread-escalate",
  "thread-handback",
]);

export const Attachment = Schema.Struct({
  content: Schema.String,
  language: Schema.optionalKey(Schema.String),
  name: Schema.String,
  type: Schema.Literals(["file", "snippet", "context"]),
});

export const ToolParams = Schema.Struct({
  action: Action,
  all: Schema.optionalKey(Schema.Boolean),
  allowSecret: Schema.optionalKey(Schema.Boolean),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
  cc: Schema.optionalKey(Schema.Array(Schema.String)),
  ccOnPurpose: Schema.optionalKey(Schema.Boolean),
  critical: Schema.optionalKey(Schema.Boolean),
  cursor: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  delegate: Schema.optionalKey(Schema.String),
  dueBy: Ask.timing.fields.dueBy,
  encrypt: Schema.optionalKey(Schema.Boolean),
  exempt: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(16))
  ),
  focus: Schema.optionalKey(Schema.Boolean),
  id: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ maximum: 200, minimum: 1 }))
  ),
  match: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  messageId: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  ),
  op: Schema.optionalKey(
    Schema.Literals([...FilterInput.fields.op.literals, "test"])
  ),
  openProjectPaneIfMissing: Schema.optionalKey(Schema.Boolean),
  prefs: Schema.optionalKey(Schema.Json),
  quiet: Schema.optionalKey(Schema.Boolean),
  record: Schema.optionalKey(Schema.Json),
  replyAll: Schema.optionalKey(Schema.Boolean),
  replyTo: Schema.optionalKey(Schema.String),
  retryOf: Schema.optionalKey(Schema.String),
  rule: Schema.optionalKey(Schema.Json),
  status: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["available", "busy", "dnd"]),
      DirectoryStatus,
      Schema.Array(DirectoryStatus),
    ])
  ),
  successor: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  supersedes: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.NonEmptyString),
  timeoutSeconds: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ maximum: 600, minimum: 1 }))
  ),
  to: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  until: Schema.optionalKey(Schema.String),
  wait: Ask.timing.fields.wait,
});

const AttentionParams = Schema.Struct({
  delegate: ToolParams.fields.delegate,
  exempt: ToolParams.fields.exempt,
  note: ToolParams.fields.note,
  prefs: ToolParams.fields.prefs,
  status: Schema.optionalKey(Schema.Literals(["available", "busy", "dnd"])),
  until: ToolParams.fields.until,
});

export type ToolParamsValue = typeof ToolParams.Type;

export const toolCall = (tool: string, params: ToolParamsValue) =>
  `${tool}(${JSON.stringify(
    Schema.encodeSync(ToolParams)(params, { onExcessProperty: "error" })
  )})`;

export type DetailValue =
  | string
  | number
  | boolean
  | readonly RecipientLevelValue[];

export interface ToolText {
  readonly text: string;
  readonly isError: boolean;
  readonly details: Readonly<Record<string, DetailValue>>;
}

export type DispatchPhase = "idle" | "issued" | "delivered";

export type Dispatch = Ref.Ref<DispatchPhase>;

export const idleDispatch = (): Dispatch =>
  Ref.makeUnsafe<DispatchPhase>("idle");

export const cancelledText = (
  params: Pick<ToolProgressParams, "to">,
  phase: DispatchPhase
): ToolText => {
  const party = params.to ?? "the recipient";

  if (phase === "delivered") {
    return {
      details: { cancelled: true, sent: true },
      isError: false,
      text: "ASK SENT; stopped waiting. The reply will arrive as a message.",
    };
  }

  return phase === "issued"
    ? {
        details: { cancelled: true, sent: "uncertain" },
        isError: true,
        text: `CANCELLED: outcome uncertain. The message may have reached ${party}; do not resend. Check with ratking pending or the thread.`,
      }
    : {
        details: { cancelled: true, sent: false },
        isError: true,
        text: `CANCELLED: not sent. Nothing reached ${party}.`,
      };
};

export type PhaseReport = (phase: SendPhase) => Effect.Effect<void>;

const dispatching = <T extends object>(
  options: T,
  dispatch?: Dispatch,
  onPhase?: PhaseReport
): T => {
  if (dispatch !== undefined) {
    Object.assign(options, { onDispatch: Ref.set(dispatch, "issued") });
  }

  if (onPhase !== undefined) {
    Object.assign(options, { onPhase });
  }

  return options;
};

type RatKingService = typeof RatKing.Service;

export const retireOwn = (
  ratking: Pick<RatKingService, "retire">,
  successor: string | undefined
) =>
  ratking.retire(
    Option.fromNullishOr(successor).pipe(
      Option.map((name) => name.trim()),
      Option.filter((name) => name !== "")
    )
  );

const handledIssuing =
  (dispatch: Dispatch, call: RatKingService["handled"]) => (id: string) =>
    Ref.set(dispatch, "issued").pipe(Effect.andThen(call(id)));

const tracked = (
  ratking: RatKingService,
  dispatch: Dispatch | undefined
): RatKingService =>
  dispatch === undefined
    ? ratking
    : { ...ratking, handled: handledIssuing(dispatch, ratking.handled) };

export interface ToolProgressParams {
  readonly action: string;
  readonly to?: string | undefined;
}

export const STARTING_PHASE = "starting Rat King";

export const phaseText = (phase: SendPhase) =>
  SendPhase.$match(phase, {
    AwaitingReply: ({ from }) => `awaiting reply from ${from}`,
    Identity: () => "waiting for identity",
    Reader: () => "waiting for reader",
    Resolving: ({ name }) => `resolving ${name}`,
    Retrying: ({ attempt, reason }) =>
      `retrying (${reason}, attempt ${attempt})`,
    Sealing: () => "sealing",
    Sending: () => "sending",
  });

export const initialPhase = (params: ToolProgressParams) => {
  const to = params.to?.trim() ?? "";

  return Match.value(params.action).pipe(
    Match.whenOr("send", "ask", "record", () =>
      to === "" ? params.action : `resolving ${to}`
    ),
    Match.when("reply", () => "finding the thread"),
    Match.whenOr("list", "list-cwd", () => "reading the directory"),
    Match.when("pending", () => "reading asks"),
    Match.when("status", () => "reading status"),
    Match.orElse((action) => action)
  );
};

export const toolProgress = (phase: string, elapsedMs = 0): ToolText => ({
  details: { elapsedMs, phase },
  isError: false,
  text:
    elapsedMs < 1000 ? phase : `${phase} · ${Math.floor(elapsedMs / 1000)}s`,
});

export type ProgressReport = (phase: string) => Effect.Effect<void>;

export const withToolLiveness = <E, R>(
  initial: string,
  action: (report: ProgressReport) => Effect.Effect<ToolText, E, R>,
  update: (progress: ToolText) => void
): Effect.Effect<ToolText, E, R> =>
  Effect.gen(function* toolLiveness() {
    const started = yield* Clock.currentTimeMillis;
    const shown = yield* Ref.make({ elapsedMs: 0, phase: initial });

    const report: ProgressReport = (phase) =>
      Ref.modify(shown, (current) =>
        current.phase === phase
          ? [Option.none<ToolText>(), current]
          : [
              Option.some(toolProgress(phase, current.elapsedMs)),
              { ...current, phase },
            ]
      ).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (progress) =>
              Effect.sync(() => {
                update(progress);
              }),
          })
        )
      );

    const ticker = yield* Effect.gen(function* toolTick() {
      const now = yield* Clock.currentTimeMillis;

      const current = yield* Ref.updateAndGet(shown, (value) => ({
        ...value,
        elapsedMs: now - started,
      }));

      update(toolProgress(current.phase, current.elapsedMs));
    }).pipe(
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.delay("1 second"),
      Effect.forkChild
    );

    const result = yield* action(report).pipe(
      Effect.ensuring(Fiber.interrupt(ticker))
    );

    const ended = yield* Clock.currentTimeMillis;

    return {
      ...result,
      details: { ...result.details, durationMs: ended - started },
    };
  });

const ok = (text: string, details: ToolText["details"] = {}): ToolText => ({
  details,
  isError: false,
  text,
});

const loud = (text: string, details: ToolText["details"] = {}): ToolText => ({
  details: { error: true, ...details },
  isError: true,
  text,
});

const successorFailure = (error: SuccessorCheckError) =>
  Match.value(error.kind).pipe(
    Match.when("no-identity", () =>
      loud(
        `This Pi has no Rat King name: ${error.reason}; retire from the Pi that holds the name.`
      )
    ),
    Match.when("unavailable", () =>
      loud(`Could not check successor ${error.name}: ${error.reason}`)
    ),
    Match.when("retired", () =>
      loud(
        `Successor ${error.name} is retired: ${error.reason}; choose a live Rat King name.`
      )
    ),
    Match.when("self", () =>
      loud(`Successor ${error.name} is this Pi's own name.`)
    ),
    Match.when("unknown", () =>
      loud(`Successor ${error.name} is unknown: ${error.reason}.`)
    ),
    Match.exhaustive
  );

const withPresence = (text: string, delivered: Delivered) =>
  delivered.presence === undefined ? text : `${text}\n${delivered.presence}`;

const presenceDetails = (delivered: Delivered) =>
  delivered.presence === undefined ? {} : { presence: delivered.presence };

const sealedDetails = ({ sealed }: Delivered) =>
  sealed === undefined ? {} : { sealed };

const recipientsOf = (delivered: Delivered) =>
  delivered.recipients ?? [{ level: "wake" as const, name: delivered.to }];

const askSealed = (delivered: Delivered) =>
  recipientsOf(delivered).length > 1
    ? ""
    : sealedFacts(delivered.sealed)
        .map((fact) => `; your ask was ${fact}`)
        .join("");

const receiptLine = (lead: string, delivered: Delivered) => {
  if (delivered.delegated !== undefined) {
    return `Delivered to ${delivered.to}; delegated to ${delivered.delegated.to}${delivered.delegated.until === undefined ? "" : ` until ${delivered.delegated.until}`} (id ${delivered.id}, seq ${delivered.seq}).${sealedSentence(delivered.sealed)}`;
  }

  return recipientsOf(delivered).length > 1 ||
    recipientsOf(delivered).some((recipient) => recipient.level === "quiet")
    ? [
        `Delivered over Rat King (id ${delivered.id}, seq ${delivered.seq}).${sealedSentence(delivered.sealed)}`,
        ...recipientLines(recipientsOf(delivered)),
      ].join("\n")
    : `${lead} ${delivered.to} over Rat King (id ${delivered.id}, seq ${delivered.seq}).${sealedSentence(delivered.sealed)}`;
};

export const receiptText = (lead: string, delivered: Delivered) =>
  [receiptLine(lead, delivered), ...recipientWarningLines(delivered)].join(
    "\n"
  );

export const queuedResult = (queued: Queued, now = 0): ToolText => ({
  details: { code: queued.code, id: queued.id, queued: true, to: queued.to },
  isError: false,
  text: [
    queuedText(queued),
    ...backupNotice(queued.code, queued.reason, now),
  ].join("\n"),
});

const notDeliveredLine = (error: NotDelivered | QuietAsk, now: number) =>
  Match.value(error.code).pipe(
    Match.whenOr("ReaderCannotRender", "AskAimedAtCc", () => error.reason),
    Match.when("Partial", () => `PARTIAL DELIVERY: ${error.reason}`),
    Match.when("Uncertain", () => {
      const [hint] = backupNotice(error.code, error.reason, now);

      return `DELIVERY UNCONFIRMED: ${error.reason}.${hint === undefined ? " Check whether it landed before resending." : `\n${hint}`}`;
    }),
    Match.orElse(() =>
      [
        `NOT DELIVERED: ${error.code}. ${error.reason}. No fallback; nothing reached the recipient.`,
        ...backupNotice(error.code, error.reason, now),
      ].join("\n")
    )
  );

export const notDeliveredText = (
  error: NotDelivered | QuietAsk | Queued,
  now = 0
) =>
  Match.value(error).pipe(
    Match.tag("Queued", (queued) => queuedResult(queued, now).text),
    Match.orElse((failure) => notDeliveredLine(failure, now))
  );

export const summarySubjectGuidance =
  "Write the summary as a subject line that tells someone scanning the list what the message is about. Leave out IDs, hashes and the recipient's name.";

export const description = (tool: string) =>
  `Rat King messaging: signed mail between named agents on any machine. Every message goes to a name's durable mailbox; whoever holds that name's lease reads it. A failed send is an error, never a silent fallback.

Messages are signed plaintext by default, readable by operators and observers such as Joel's phone feed. Pass encrypt: true on send, ask or reply to end-to-end encrypt anything containing customer data or private transcripts. With encrypt: true, summary and attachments are sealed with the body; the local receipt ledger stores metadata only.

A send whose body, summary, attachments or record carries a credential (private key, API token, labelled password) is refused before sealing, encrypted or not, because the receiver's transcript keeps the plaintext. Send a secret reference instead (its secret-store name, sc fetch). For a deliberate sealed hand-off pass allowSecret: true with encrypt: true; the use is logged without the value. Tool arguments can remain in your session transcript.

Address agents by Rat King name (for example switchboard, or project/row). list defaults to non-retired names, hides session/probe/canary names, and marks role targets. match filters names (a trailing / means prefix). status: live, idle, retired or unknown (or an array) selects observed standing. Live means the projected lease has not expired; unknown means standing was not verified. Degraded directories can return index-only results. Short or empty pages can still have a cursor. all: true includes retired and ephemeral names and DIDs without waking readers. Default pages use limit and offset; explicit status/all pages return cursor: for continuation with the same filters, up to 100 names and under 4 KB.

send, ask and reply accept cc: ["name", ...]. On send and ask, to: is for whoever must act, and wakes them unless quiet: true requests next-turn or digest delivery. quiet is not for asks. cc: is for whoever should know: a quiet copy that does not wake. A send whose message or summary addresses a cc'd name (@name, or an "ask for name" line) is refused; pass ccOnPurpose: true if the cc is deliberate. reply defaults to reply-all, and its cc adds names; replyAll: false answers only the sender and any cc. On reply, to: must name the sender or relay. It cannot redirect a reply. Use cc for a quiet copy or send to wake someone else. To answer a message that arrived before this Pi's reader last started, add to: the asker's name. handled with replyTo confirms a relayed original to its desk without replying to the sender.

Give every send, ask and reply a summary: one line, at most 280 characters; longer is trimmed and the full text leads the message. Lead with the point or the ask. Phones and compact views show it first; the message holds the detail.
${summarySubjectGuidance}

thread-claim, thread-release, thread-escalate and thread-handback take to: router name and thread: conversation root or explicit key. A first reply to a forwarded thread also claims it. Release removes only your subscription; handback also wakes the router to re-dispatch. Escalate wakes the router without releasing ownership. Use message for the reason and encrypt: true for private text.

filter add|remove|list changes receiver wake and display rules only; operator mail and direct asks bypass filters. filter test with id: a received message id is a dry run: it shows the sender name the rules compare, each rule in order with match or no match, and the verdict, and changes nothing.

A name held by another reader stays send-only, without background acquisition. claim retries that name once. RATKING_NAME=off disables name claims and leases. Forks mint their own derived names; they never inherit a parent's reader.

Usage:
  ${tool}({ action: "send", to: "name", summary: "...", message: "..." }) → Deliver a message
  ${tool}({ action: "send", to: "name", message: "...", encrypt: true }) → Deliver an encrypted message
  ${tool}({ action: "record", to: "name", type: "sh.mschf.agentgraph.checkin", record: { ... } }) → Validate then send typed data
  ${tool}({ action: "ask", to: "name", summary: "...", message: "..." }) → Ask and get the reply as a message; your turn is not blocked
  ${tool}({ action: "reply", replyTo: "<id>", summary: "...", message: "..." }) → Answer a message by its id
  ${tool}({ action: "read", id: "<id>" })                             → Full text of one message in your mailbox, by its full id
  ${tool}({ action: "pending" })                                     → Unanswered inbound asks and open outbound asks
  ${tool}({ action: "list" })                                       → Directory names and roles, each with its role line
  ${tool}({ action: "list", match: "muster/" })                     → Matching directory names and roles
  ${tool}({ action: "list", all: true, limit: 50, offset: 0 })       → Full directory page with DIDs, including retired names
  ${tool}({ action: "list", status: ["live", "idle"] })             → Lease-filtered page; follow cursor even after an empty page
  ${tool}({ action: "status" })                                      → This Pi's name and reader
  ${tool}({ action: "claim" })                                       → Retry a blocked name claim once
  ${tool}({ action: "attention" })                                   → Public status and private preferences; status/until/note sets status, prefs replaces preferences (Jev now/later use decimals 0..1)
  ${tool}({ action: "filter", op: "add", rule: { id: "quiet", match: { from: "project/*" }, route: "quiet" } }) → Add a rule; remove uses id, list shows local hits and expiry, 8/page via offset
  ${tool}({ action: "retire", successor: "name" })                   → Retire this Pi's own name; mail to it is refused naming the successor, and this reader stops`;

export const promptSnippet = (tool: string) =>
  `Message other agents over Rat King with ${tool}: send, async ask, reply by id, list the directory.`;

const readerText = (reader: ReaderState) =>
  ReaderState.$match(reader, {
    Acquiring: () => "acquiring lease",
    Live: ({ expiresAt, generation }) =>
      `live, lease generation ${generation} until ${expiresAt}`,
    Minting: ({ name }) => `minting ${name}`,
    Refused: ({ reason }) => `REFUSED: ${reason}`,
    Retrying: ({ attempt, reason }) =>
      `retrying (attempt ${attempt}): ${reason}`,
    SendOnly: ({ reason }) => `send-only: ${reason}`,
    Starting: () => "starting",
  });

export const STARTING_FOOTER = "🐀 starting";

export const IDENTITY_FOOTER = "🐀 identity";

export const offFooter = (reason: string) => `🐀 off · ${reason}`;

const footerText = (reader: ReaderState) =>
  ReaderState.$match(reader, {
    Acquiring: ({ name }) => `🐀 acquiring ${name}`,
    Live: ({ name }) => `🐀 live ${name}`,
    Minting: ({ name }) => `🐀 minting ${name}`,
    Refused: ({ reason }) => offFooter(`REFUSED: ${reason}`),
    Retrying: ({ attempt, reason }) =>
      `🐀 retrying (attempt ${attempt}): ${reason}`,
    SendOnly: ({ reason }) => `🐀 send-only · ${reason}`,
    Starting: () => IDENTITY_FOOTER,
  });

export const readerFooter = (reader: ReaderState) =>
  ReaderState.$is("Live")(reader) || ReaderState.$is("SendOnly")(reader)
    ? undefined
    : footerText(reader);

const outboxLineOf = (status: Status, now: number) =>
  outboxStatusLine(status, now);

const queuedOf = (status: Status) =>
  status.outboxUnreadable === undefined
    ? (status.outbox?.queued ?? 0)
    : "unreadable";

export const statusText = (_tool: string, status: Status) => {
  const self = Option.match(status.self, {
    onNone: () => "no identity yet",
    onSome: ({ did, name }) => `${name} (${did})`,
  });

  const reader = readerText(status.reader);

  const quarantine =
    status.quarantine.count === 0
      ? ""
      : ` · quarantined ${status.quarantine.count}${Option.match(
          status.quarantine.latest,
          {
            onNone: () => "",
            onSome: (latest) =>
              ` (latest seq ${latest.seq} from ${latest.senderDid}: ${latest.reason})`,
          }
        )}`;

  return `🐀 status: ${self} · reader ${reader}${quarantine} · mailbox ${status.endpoint}`;
};

const withAttachments = (params: ToolParamsValue) =>
  Option.map(Option.fromNullishOr(params.message), (message) =>
    params.attachments === undefined || params.attachments.length === 0
      ? message
      : [
          message,
          ...params.attachments.map(
            (item) =>
              `--- ${item.type}: ${item.name}${item.language === undefined ? "" : ` (${item.language})`}\n${item.content}`
          ),
        ].join("\n\n")
  );

export const SECRET_OVERRIDE = "allowSecret: true and encrypt: true";

const attachmentSecret = (params: ToolParamsValue) =>
  params.allowSecret === true
    ? Option.none()
    : findSecret({ attachments: params.attachments ?? [] });

const needMerged = (params: ToolParamsValue, lead?: string) =>
  Option.match(
    Option.fromNullishOr(
      withSummaryLead(lead, Option.getOrUndefined(withAttachments(params)))
    ),
    {
      onNone: () => Effect.fail(loud("Missing 'message' parameter")),
      onSome: Effect.succeed,
    }
  );

const needMessage = (params: ToolParamsValue, lead?: string) =>
  Option.match(attachmentSecret(params), {
    onNone: () => needMerged(params, lead),
    onSome: (found) =>
      Effect.fail(
        loud(secretRefusalPrompt({ found, override: SECRET_OVERRIDE }), {
          code: "SecretInMessage",
        })
      ),
  });

const needTo = (params: ToolParamsValue) =>
  params.to === undefined || params.to.trim() === ""
    ? Effect.fail(
        loud(
          params.cwd === undefined
            ? "Missing 'to' parameter"
            : "Rat King addresses agents by name; cwd targeting is not supported. Pass 'to'."
        )
      )
    : Effect.succeed(params.to.trim());

const verdictText = (verdict: Verdict): string =>
  Verdicts.$match(verdict, {
    Later: ({ window }) => `digest ${String(Math.round(window / 60_000))}m`,
    Never: () => "hide",
    Next: () => "quiet, next turn",
    Now: () => "wake",
  });

const ruleState = (rule: RuleTrace, fired: boolean): string => {
  if (!rule.matched) {
    return rule.expired ? "no match (expired)" : "no match";
  }

  return fired ? "match" : "match (not reached)";
};

const verdictLine = (trace: FilterTrace, enabled: boolean): string => {
  if (!enabled) {
    return "verdict: no rule runs; attention levers are off on this Pi";
  }

  if (trace.bypass !== undefined) {
    return `verdict: no rule runs; ${trace.bypass === "operator" ? "operator mail" : "a direct ask"} bypasses filters`;
  }

  return trace.verdict === undefined || trace.fired === undefined
    ? "verdict: no rule fires; normal delivery decides"
    : `verdict: ${trace.fired} fires → ${verdictText(trace.verdict)}`;
};

export const filterTestLines = (
  id: string,
  source: "journal" | "mailbox",
  arrival: Arrival,
  rules: readonly Prefs.RuleValue[] | undefined,
  enabled: boolean,
  now: number
): readonly string[] => {
  const trace = filterTrace(arrival, rules, now);
  const first = trace.rules.findIndex((rule) => rule.matched);

  return [
    `filter test ${id} · from the ${source} · dry run, nothing changed`,
    `sender compared: ${trace.sender ?? "none (unverified, no resolved name)"} · claimed ${arrival.from ?? "none"} · ${arrival.verified === true ? "verified" : "unverified"}`,
    ...(trace.rules.length === 0 ? ["no rules"] : []),
    ...trace.rules.map(
      (rule, index) =>
        `${String(index + 1)}. ${rule.id} · ${rule.route} · ${ruleState(rule, index === first)}`
    ),
    verdictLine(trace, enabled),
  ];
};

const filterTest = Effect.fn("RatKing.filterTest")(function* filterTest(
  id: string | undefined
) {
  if (id === undefined || id.trim() === "") {
    return loud("filter test needs id: the received message id");
  }

  const inbox = yield* Effect.serviceOption(Inbox);

  if (Option.isNone(inbox)) {
    return loud("Local received mail is unavailable in this runtime");
  }

  const found = yield* inbox.value.filterArrival(id.trim());

  if (Option.isNone(found)) {
    return loud(
      `No message ${id} found in the local journal or the mailbox. It may have expired.`
    );
  }

  const levers = yield* inbox.value.filterLevers;
  const now = yield* Clock.currentTimeMillis;
  const { received, sender, source } = found.value;

  const arrival: Arrival =
    "record" in received
      ? {
          from: received.from,
          kind: "data",
          sender,
          type: received.record.$type,
          verified: received.verified,
        }
      : {
          ...received,
          sender,
          type:
            received.kind === "data" ? recordType(received.body) : "message",
        };

  return ok(
    filterTestLines(
      id.trim(),
      source,
      arrival,
      levers.prefs.rules,
      levers.enabled,
      now
    ).join("\n")
  );
});

const readText = (received: Inbound | InboundRecord) => {
  const text =
    "record" in received
      ? JSON.stringify(received.record, null, 2)
      : received.body;

  return received.verified
    ? text
    : `From ${senderText({ did: received.did, from: received.from, verified: false })} · id ${received.id}\n\n${letterText(false, text)}`;
};

const readMail = Effect.fn("RatKing.readMail")(function* readMail(
  id: string | undefined
) {
  if (id === undefined || id.trim() === "") {
    return loud("Missing 'id' parameter");
  }

  const inbox = yield* Effect.serviceOption(Inbox);

  if (Option.isNone(inbox)) {
    return loud("Local received mail is unavailable in this runtime");
  }

  const local = yield* inbox.value.readReceived(id).pipe(Effect.result);

  if (Result.isSuccess(local) && Option.isSome(local.success)) {
    const { received } = local.success.value;

    return ok(readText(received));
  }

  return yield* inbox.value.readPage({ id, scope: "history" }).pipe(
    Effect.match({
      onFailure: (error) => loud(error.reason),
      onSuccess: ({ messages, unreadable }) => {
        const [found, ...others] = oneEach(
          messages,
          id,
          ({ received }) => received
        );

        if (others.length > 0) {
          return loud(
            sharedReason(
              id,
              [found, ...others].flatMap((item) =>
                item === undefined ? [] : [item.received]
              )
            )
          );
        }

        if (found === undefined) {
          if (unreadable.some((entry) => entry.id === refParts(id).id)) {
            return loud(
              `Message ${id} is in this mailbox but could not be verified.`
            );
          }

          return Result.isFailure(local)
            ? loud(local.failure.reason)
            : loud(`No message ${id} in this mailbox. read needs the full id.`);
        }

        const { received } = found;

        return ok(readText(received));
      },
    })
  );
});

export const runAction = Effect.fn("RatKing.runAction")(function* runAction(
  tool: string,
  askTimeout: Duration.Input,
  params: ToolParamsValue,
  dispatch?: Dispatch,
  localHits: Effect.Effect<
    Readonly<Record<string, number>>,
    PlatformError | Schema.SchemaError
  > = Effect.succeed({}),
  onPhase?: PhaseReport
) {
  const ratking = tracked(yield* RatKing, dispatch);

  const { clamp, options: encryption } = sendingOptions(params);

  const lead = params.action === "record" ? undefined : clamp?.full;

  if (params.openProjectPaneIfMissing === true) {
    return loud(
      "openProjectPaneIfMissing is not available on Rat King; launch the agent first, then send."
    );
  }

  if (params.action === "connect") {
    return loud("Use /ratking connect in an interactive Pi");
  }

  if (params.action === "read") {
    return yield* readMail(params.id);
  }

  return yield* Match.value(params.action).pipe(
    Match.when("claim", () =>
      Effect.serviceOption(ReaderControl).pipe(
        Effect.flatMap((control) =>
          Option.match(control, {
            onNone: () =>
              Effect.succeed(
                loud("Reader claim is unavailable in this runtime")
              ),
            onSome: (reader) =>
              reader.claim.pipe(
                Effect.map((outcome) =>
                  ClaimOutcome.$match(outcome, {
                    Held: ({ holder }) =>
                      loud(
                        `Name claim not attempted: the lease is held by ${holder.session} (${holder.harness}, generation ${holder.generation}, expires ${holder.expiresAt}).`
                      ),
                    Idle: () =>
                      loud("No blocked name claim is waiting. Check status."),
                    Requested: () =>
                      ok(
                        "One explicit name claim requested. Check status for the lease outcome."
                      ),
                  })
                )
              ),
          })
        )
      )
    ),
    Match.when(Whoami.piAction, () =>
      Effect.all([ratking.status, Clock.currentTimeMillis]).pipe(
        Effect.map(([status, now]) => {
          const text = [
            statusText(tool, status),
            ...Option.toArray(outboxLineOf(status, now)),
          ].join("\n");

          return ReaderState.$is("Refused")(status.reader)
            ? loud(text)
            : ok(text);
        })
      )
    ),
    Match.whenOr("list", "list-cwd", () =>
      Effect.gen(function* list() {
        const roles =
          params.action === "list" &&
          params.all !== true &&
          params.status === undefined &&
          params.cursor === undefined
            ? Option.some(yield* ratking.roles.pipe(Effect.result))
            : Option.none();

        const status = yield* ratking.status;

        const own = Option.getOrUndefined(
          status.self.pipe(Option.map(({ name }) => name))
        );

        if (
          params.all === true ||
          params.status !== undefined ||
          params.cursor !== undefined
        ) {
          return yield* directoryPage(ratking, params).pipe(
            Effect.map((text) => ok(text)),
            Effect.catch((error) =>
              Effect.succeed(
                loud(
                  `Directory unavailable: ${Schema.is(IssuerError)(error) ? error.reason : String(error)}`
                )
              )
            )
          );
        }

        const { entries, notice } = yield* directorySearch(
          ratking,
          params.match,
          Option.getOrElse(yield* Effect.serviceOption(Settings), () => ({
            issuer: Option.none(),
            reserved: {},
          }))
        );

        const footer = `\n${notice}`;

        if (Option.isSome(roles)) {
          const listed = roles.value;

          if (Result.isSuccess(listed)) {
            const targets = new Set(
              listed.success.map((entry) => entry.target)
            );

            const marked = entries.map((entry) => ({
              ...entry,
              roleTarget: entry.roleTarget === true || targets.has(entry.name),
            }));

            return ok(
              `${listView(marked, own, params).text}\n\n${rolesView(listed.success, own, params).text}${footer}`
            );
          }

          return ok(
            `Roles unavailable (${listed.failure.reason}); showing the directory instead.\n${listView(entries, own, params).text}${footer}`
          );
        }

        return ok(`${listView(entries, own, params).text}${footer}`);
      })
    ),
    Match.when("filter", () =>
      Effect.gen(function* filter() {
        if (params.op === "test") {
          return yield* filterTest(params.id);
        }

        const input = yield* Schema.decodeUnknownEffect(FilterInput)(params);

        const rules = yield* filterRules(
          { change: ratking.attention, editPrefs: ratking.editPreferences },
          input
        );

        const hits = yield* localHits;

        return ok(
          filterLines(
            rules,
            hits,
            params.offset ?? 0,
            Math.min(params.limit ?? 8, 8)
          ).join("\n")
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(loud(`Filter refused: ${String(error)}`))
        )
      )
    ),
    Match.when("attention", () =>
      Schema.decodeUnknownEffect(AttentionParams)(params).pipe(
        Effect.flatMap((input) => ratking.attention(input)),
        Effect.map((value) =>
          ok(
            JSON.stringify(
              {
                prefs: decimalPreferences(value.prefs),
                status: value.status,
              },
              null,
              2
            )
          )
        ),
        Effect.catch((error) =>
          Effect.succeed(loud(`Attention refused: ${String(error)}`))
        )
      )
    ),
    Match.when("cancel", () =>
      Effect.succeed(
        loud(
          "cancel is not possible on Rat King: an accepted message is already in the recipient's mailbox. Send a correction instead."
        )
      )
    ),
    Match.when("handover", () =>
      Effect.succeed(
        loud(
          "handover is not supported by Rat King yet. Summarise the work yourself and use send."
        )
      )
    ),
    Match.when("pending", () =>
      ratking.pending.pipe(
        Effect.flatMap((asks) =>
          Effect.all([Clock.currentTimeMillis, ratking.status]).pipe(
            Effect.map(([now, status]) =>
              asks.length === 0
                ? ok(
                    [
                      "No unresolved inbound or outbound asks.",
                      ...Option.toArray(outboxLineOf(status, now)),
                    ].join("\n"),
                    { queued: queuedOf(status) }
                  )
                : ok(
                    [
                      ...Option.toArray(outboxLineOf(status, now)),
                      "**Inbound unanswered asks:**",
                      ...asks
                        .filter((ask) => ask.outbound === undefined)
                        .map(
                          (ask) =>
                            `- ${senderText(ask)} · ${ask.id} · ${ask.verified === false ? flatText(ask.preview) : ask.preview}`
                        ),
                      "**Outbound open asks:**",
                      ...asks.flatMap((ask) =>
                        ask.outbound === undefined
                          ? []
                          : [
                              `- to ${ask.outbound.to} · ${ask.id} · ${ask.outbound.summary} · ${askAge(ask.outbound, now)} · dueBy ${ask.outbound.dueBy === undefined ? "none" : DateTime.formatIso(DateTime.makeUnsafe(ask.outbound.dueBy))}`,
                            ]
                      ),
                    ].join("\n"),
                    { pending: asks.length, queued: queuedOf(status) }
                  )
            )
          )
        )
      )
    ),
    Match.when("handled", () =>
      Effect.gen(function* handled() {
        if (params.replyTo === undefined) {
          return loud("Pass replyTo: the original id of the relayed message.");
        }

        const delivered = yield* ratking.handled(params.replyTo);

        if ("acked" in delivered) {
          return ok(
            `Handled recorded for ${delivered.id}: this Pi no longer holds the relayed message, so its delivery was acknowledged and no confirmation was sent to the desk.`,
            { acked: true, id: delivered.id, replyTo: params.replyTo }
          );
        }

        return ok(
          `Handled confirmed to ${delivered.to} (id ${delivered.id}, seq ${delivered.seq}).`,
          { id: delivered.id, replyTo: params.replyTo, seq: delivered.seq }
        );
      })
    ),
    Match.when("reply", () =>
      Effect.gen(function* reply() {
        const message = yield* needMessage(params, lead);

        const pending = (yield* ratking.pending).filter(
          (ask) => ask.outbound === undefined
        );

        const target =
          params.replyTo ?? (pending.length === 1 ? pending[0]?.id : undefined);

        if (target === undefined) {
          return loud(
            pending.length === 0
              ? "No pending ask to reply to; pass replyTo from the message, or use send."
              : `Several asks are pending; pass replyTo: ${pending.map((ask) => ask.id).join(", ")}`
          );
        }

        const delivered = yield* ratking.reply(
          target,
          message,
          dispatching(
            {
              ...encryption,
              cc: params.cc ?? [],
              replyAll: params.replyAll ?? true,
              to: params.to,
            },
            dispatch,
            onPhase
          )
        );

        return ok(
          [
            withPresence(
              receiptText("Reply delivered to", delivered),
              delivered
            ),
            ...(delivered.hint === undefined ? [] : [delivered.hint]),
          ].join("\n"),
          {
            id: delivered.id,
            recipients: recipientsOf(delivered),
            replyTo: target,
            seq: delivered.seq,
            to: delivered.to,
            ...presenceDetails(delivered),
            ...sealedDetails(delivered),
          }
        );
      })
    ),
    Match.whenOr(
      "thread-claim",
      "thread-release",
      "thread-escalate",
      "thread-handback",
      () =>
        Effect.gen(function* threadControl() {
          const to = yield* needTo(params);

          const record = yield* Schema.decodeUnknownEffect(ThreadControl)({
            $type: "sh.mschf.ratking.thread#control",
            op: params.action.slice("thread-".length),
            thread: params.thread,
          }).pipe(
            Effect.mapError(() =>
              loud(
                "Thread actions need to: router name and thread: conversation root or explicit key."
              )
            )
          );

          if (params.message !== undefined) {
            Object.assign(record, { message: params.message });
          }

          const delivered = yield* ratking.send(
            to,
            record,
            dispatching<SendOptions>(
              { ...encryption, kind: "data" },
              dispatch,
              onPhase
            )
          );

          return ok(
            `Thread ${record.op} delivered to ${delivered.to} (id ${delivered.id}).`,
            {
              id: delivered.id,
              thread: record.thread,
              to: delivered.to,
            }
          );
        })
    ),
    Match.when("record", () =>
      Effect.gen(function* record() {
        const value = yield* validateRecord(params.type, params.record).pipe(
          Effect.mapError((error) => loud(invalidRecordText(error)))
        );

        yield* requireDeskEncryption(value.$type, encryption.encrypt).pipe(
          Effect.mapError((error) => loud(deskRecordNeedsEncryptText(error)))
        );

        const to = yield* needTo(params);

        const body =
          value.$type === "sh.mschf.agentgraph.wake"
            ? yield* Schema.decodeUnknownEffect(LexiconRecord)(value).pipe(
                Effect.mapError((error) => loud(error.message))
              )
            : JSON.stringify(value);

        const delivered = yield* ratking.send(
          to,
          body,
          dispatching<SendOptions>(
            {
              ...encryption,
              cc: params.cc ?? [],
              kind: "data",
              summary: params.summary ?? recordSummary(value),
            },
            dispatch,
            onPhase
          )
        );

        return ok(
          `Record delivered to ${delivered.to} over Rat King (id ${delivered.id}, seq ${delivered.seq}).`,
          { id: delivered.id, seq: delivered.seq, to: delivered.to }
        );
      })
    ),
    Match.when("send", () =>
      Effect.gen(function* send() {
        const to = yield* needTo(params);
        const message = yield* needMessage(params, lead);

        const delivered = yield* ratking.send(
          to,
          message,
          dispatching({ ...encryption, cc: params.cc ?? [] }, dispatch, onPhase)
        );

        return ok(
          [
            withPresence(receiptText("Delivered to", delivered), delivered),
            ...(delivered.hint === undefined ? [] : [delivered.hint]),
          ].join("\n"),
          {
            id: delivered.id,
            recipients: recipientsOf(delivered),
            seq: delivered.seq,
            to: delivered.to,
            ...presenceDetails(delivered),
            ...sealedDetails(delivered),
          }
        );
      })
    ),
    Match.when(Ask.name, () =>
      Effect.gen(function* ask() {
        const to = yield* needTo(params);
        const message = yield* needMessage(params, lead);

        const askOptions: AskOptions = dispatching(
          { ...encryption, cc: params.cc ?? [] },
          dispatch,
          onPhase
        );

        if (params.wait === true && dispatch !== undefined) {
          Object.assign(askOptions, {
            onDelivered: Ref.set(dispatch, "delivered"),
          });
        }

        const { delivered, reply } = yield* Ask.invoke(
          ratking,
          to,
          message,
          askOptions,
          params,
          params.wait === true
            ? `${params.timeoutSeconds ?? 600} seconds`
            : askTimeout
        );

        if (reply === undefined) {
          return ok(
            withPresence(
              [
                `${[`✓ asked ${delivered.to}`, delivered.id.slice(0, 8), ...sealedFacts(delivered.sealed)].join(" · ")}\nThe reply arrives as a message; your turn is not blocked.`,
                ...recipientWarningLines(delivered),
              ].join("\n"),
              delivered
            ),
            {
              id: delivered.id,
              recipients: recipientsOf(delivered),
              seq: delivered.seq,
              to: delivered.to,
              ...sealedDetails(delivered),
            }
          );
        }

        return ok(
          [
            ...(recipientsOf(delivered).length > 1
              ? [receiptText("Delivered to", delivered), ""]
              : recipientWarningLines(delivered)),
            `**Reply from ${senderText(reply)}** (id ${reply.id}${reply.sealed === true ? ", sealed" : ""}${askSealed(delivered)}):\n${letterText(reply.verified, reply.body)}`,
          ].join("\n"),
          {
            id: delivered.id,
            recipients: recipientsOf(delivered),
            replyId: reply.id,
            seq: delivered.seq,
            to: delivered.to,
            ...sealedDetails(delivered),
          }
        );
      })
    ),
    Match.when("retire", () =>
      Effect.gen(function* retire() {
        const checked =
          params.successor === undefined || params.successor.trim() === ""
            ? undefined
            : yield* checkSuccessor(ratking, params.successor.trim()).pipe(
                Effect.catchTag("SuccessorCheckError", (error) =>
                  Effect.succeed(successorFailure(error))
                )
              );

        if (checked !== undefined && "isError" in checked) {
          return checked;
        }

        const retired = yield* retireOwn(
          ratking,
          checked?.name ?? params.successor
        );

        return ok(
          `Retired ${retired.name} at ${retired.retiredAt}. Mail to it is now refused${
            retired.successor === undefined
              ? ""
              : `, naming ${retired.successor} as the current row`
          }. ${retired.left} This reader stops; a new session under this name acquires its lease and clears the retirement.`,
          { name: retired.name, retired: true }
        );
      })
    ),
    Match.exhaustive,
    Deadline.timeoutOrElse({
      duration:
        params.action === "ask" && params.wait === true
          ? Math.min(
              600_000,
              Math.max(1, (params.timeoutSeconds ?? 600) * 1000)
            )
          : Deadline.OPERATION_MS,
      orElse: () =>
        Effect.succeed(
          loud(
            "Caller deadline exceeded. A dispatched message may have reached the mailbox; check pending/inbox before resending."
          )
        ),
    }),
    Effect.map((result) =>
      clamp === undefined || result.isError
        ? result
        : { ...result, text: `${result.text}\n${clamp.note}` }
    ),
    Effect.catchTags({
      AskFailed: (error) =>
        Effect.succeed(
          loud(`${error.code}: ${error.reason}`, { code: error.code })
        ),
      NotDelivered: (error) =>
        Effect.gen(function* displayFailure() {
          const now = yield* Clock.currentTimeMillis;

          return loud(
            Match.value(error).pipe(
              Match.when({ secret: Match.defined }, ({ secret }) =>
                secretRefusalPrompt({
                  found: secret,
                  override: SECRET_OVERRIDE,
                })
              ),
              Match.when({ addressed: Match.defined }, ({ addressed }) =>
                ccRefusalPrompt({
                  action: params.action,
                  addressed,
                  call: (call) => toolCall(tool, call),
                })
              ),
              Match.orElse((failure) => notDeliveredText(failure, now))
            ),
            { code: error.code }
          );
        }),
      Queued: (queued) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => queuedResult(queued, now))
        ),
      QuietAsk: (error) =>
        Effect.succeed(
          loud(
            literalPrompt({
              accepted: "quiet messages and replies; asks without quiet",
              debug: error.debug,
              fix: error.fix,
              tag: error._tag,
              why: error.why,
            }),
            { code: error._tag }
          )
        ),
    }),
    Effect.match({ onFailure: (text) => text, onSuccess: (text) => text })
  );
});

export const notConfiguredText = (error: NotConfigured) =>
  loud(`NOT DELIVERED: NotConfigured. ${error.reason}.`, {
    code: "NotConfigured",
  });
