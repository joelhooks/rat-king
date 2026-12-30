// @effect-diagnostics asyncFunction:off -- Pi's extension API is the Promise boundary; Effect owns the work behind it.
import type {
  EventBus,
  ExtensionAPI,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PassIngest from "@rat-king/lexicon/desk.ingest";
import { PassRun } from "@rat-king/lexicon/pass-request";
import { Transport } from "@rat-king/lexicon/transport";
import {
  base64url,
  recordType,
  transportLayer,
} from "@rat-king/mailbox-client";
import { ownerCid } from "@rat-king/mailbox-client/owner-queue";
import { decodeAgentGraphBody } from "@rat-king/ratking-client/agentgraph";
import {
  attend,
  formatReason,
  Reasons,
  Verdicts,
} from "@rat-king/ratking-client/attend";
import type { Verdict } from "@rat-king/ratking-client/attend";
import { countFilterHit, filterHits } from "@rat-king/ratking-client/attention";
import {
  NotConfigured,
  resolveTurnOwner,
  Settings,
  toolName,
} from "@rat-king/ratking-client/config";
import { deliveryReason, injects } from "@rat-king/ratking-client/delivery";
import {
  deskRecordNeedsEncryptText,
  requireDeskEncryption,
} from "@rat-king/ratking-client/desk-encrypt";
import { directoryLayer } from "@rat-king/ratking-client/directory";
import { claimName, ensureIdentity } from "@rat-king/ratking-client/identity";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { issuerLayer } from "@rat-king/ratking-client/issuer";
import { lateLine } from "@rat-king/ratking-client/late-line";
import { appendLog } from "@rat-king/ratking-client/log";
import { canonicalName, isReserved } from "@rat-king/ratking-client/name";
import type { ReservedValue } from "@rat-king/ratking-client/name";
import { outboxNotices } from "@rat-king/ratking-client/outbox-view";
import {
  importDeskSigningKey,
  makePassLauncher,
  PassStart,
} from "@rat-king/ratking-client/pass-launcher";
import type { PassLauncher } from "@rat-king/ratking-client/pass-launcher";
import {
  makeRunRegistry,
  passFailure,
} from "@rat-king/ratking-client/pass-registry";
import {
  servePassSocket,
  socketPath,
} from "@rat-king/ratking-client/pass-socket";
import {
  COPY_BODY_MAX,
  COPY_NOTE,
  Kind,
  renderInboundBody,
  LexiconRecord,
  RelaySource,
  renderInbound,
} from "@rat-king/ratking-client/payload";
import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { queuedText } from "@rat-king/ratking-client/queued";
import {
  NotDelivered,
  Inbox,
  RatKing,
  ReaderState,
  ratKingLayer,
} from "@rat-king/ratking-client/ratking";
import type { Deliver, SendOptions } from "@rat-king/ratking-client/ratking";
import { recentMap } from "@rat-king/ratking-client/recent";
import {
  CONTROL_RECORD_TYPES,
  recordNotice,
  recordRuleVerdict,
} from "@rat-king/ratking-client/record-visibility";
import { sealedText } from "@rat-king/ratking-client/sealed-text";
import { secretStoreLayer } from "@rat-king/ratking-client/secrets";
import { senderText, viaRouter } from "@rat-king/ratking-client/sender-text";
import { shownId } from "@rat-king/ratking-client/shared-id";
import { markedRow } from "@rat-king/ratking-client/stranger-text";
import type {
  UnopenedLine,
  UnopenedNotice,
} from "@rat-king/ratking-client/unopened-notice";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  Deferred,
  Duration,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Match,
  Option,
  Path,
  Ref,
  Predicate,
  Schedule,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { Type } from "typebox";

import { ancestorsOf, parentOfProcess } from "./ancestry.ts";
import { drainSetting, drainWindow, watchDrain } from "./drained.ts";
import type { DrainClock } from "./drained.ts";
import { paneLabel } from "./herdr.ts";
import { piClassifier, shadowJournal } from "./jev-shadow-host.ts";
import { shadowReader } from "./jev-shadow.ts";
import type { ClassifyJev } from "./jev-shadow.ts";
import { messageView } from "./message-view.ts";
import {
  autoName,
  chooseName,
  connectedFacts,
  heldElsewhere,
  heldNotice,
  heldReason,
  interactiveSession,
  NAME_ENTRY,
  parseNameEntries,
  parentEntry,
  shouldRecord,
  stateName,
} from "./name.ts";
import type {
  NameChoice,
  NamedFacts,
  NameEntryValue,
  NameSourceValue,
} from "./name.ts";
import { digestView, recordView } from "./notice-view.ts";
import {
  applyDelivery,
  DIGEST_MESSAGE,
  digestLabel,
  digestReason,
  DISPLAY_ONLY,
  expiresDuringHold,
  inbox,
  MAIL_HOLD_MS,
  MAIL_MESSAGE,
  NEXT_TURN_DELIVERY,
  shownAs,
  shownIds,
  shownCursor,
  shownPending,
  verdictToHold,
  WAKE_MESSAGE,
  WAKE_REASON,
} from "./pending.ts";
import type { DigestVariant, FlushDelivery, PendingMail } from "./pending.ts";
import { loadPiSettings, settingsLayer } from "./pi-settings.ts";
import {
  againOutcome,
  noNameOutcome,
  RETIRE_COMMAND,
  RETIRE_COMMAND_DESCRIPTION,
  retireCommand,
} from "./retire.ts";
import type { RetireOutcome, Retirement } from "./retire.ts";
import { forkLabel, parentSessionId } from "./session-parent.ts";
import { shellIdentity } from "./shell-identity.ts";
import type { ShellIdentity } from "./shell-identity.ts";
import { T3_NOT_ENROLLED, threadName } from "./t3-enrollment.ts";
import { callView, resultView } from "./tool-view.ts";
import {
  cancelledText,
  description,
  IDENTITY_FOOTER,
  idleDispatch,
  initialPhase,
  notConfiguredText,
  notDeliveredText,
  offFooter,
  phaseText,
  promptSnippet,
  readerFooter,
  runAction,
  STARTING_FOOTER,
  STARTING_PHASE,
  summarySubjectGuidance,
  ToolParams,
  toolProgress,
  withToolLiveness,
} from "./tool.ts";
import type { ProgressReport, ToolText } from "./tool.ts";
import type { Labels } from "./tui.ts";
import { turnEndings } from "./turn-outcome.ts";
import { turnReporter } from "./turn-record.ts";
import type { TurnReporter } from "./turn-record.ts";
import { recovering } from "./turn-recovery.ts";
import { waitingDisplay } from "./waiting-display.ts";
import {
  flushWake,
  receiveWake,
  shownTurnKeys,
  turnInbox,
  TURN_SHOWN_ENTRY,
  WAKE_RECORD,
} from "./wake-record.ts";

export const SEND_EVENT = "ratking/send";

export const SEND_RESULT_EVENT = "ratking/send:result";

export const MESSAGE_EVENT = "ratking/message";

export const RECORD_EVENT = "ratking/record";

export const STATUS_EVENT = "ratking/status";

export const STATUS_RESULT_EVENT = "ratking/status:result";

export interface ReaderStatus {
  readonly name: string | null;
  readonly did: string | null;
  readonly reader: "live" | "acquiring" | "retired" | "off" | "send-only";
  readonly leaseGeneration?: number;
  readonly leaseUntil?: string;
}

export const RETIRE_EVENT = "ratking/retire";

export const RETIRE_RESULT_EVENT = "ratking/retire:result";

const RELEASE_WAIT_MS = 2000;

const DIGEST_LINE_MAX = 160;

const DIGEST_TICK = Duration.minutes(1);

const underHeader = (content: string, notes: readonly string[]) => {
  const lines = content.split("\n");

  const end = lines.findIndex(
    (line, index) => index > 0 && (line === "" || line.startsWith("- "))
  );

  const header = end === -1 ? lines : lines.slice(0, end);
  const rest = end === -1 ? [] : lines.slice(end);

  return [
    ...header,
    ...notes,
    ...(rest[0]?.startsWith("- ") === true ? [""] : []),
    ...rest,
  ].join("\n");
};

export const digestLine = (inbound: Inbound) => {
  const gist = Option.getOrElse(inbound.summary, () =>
    inbound.body.length > DIGEST_LINE_MAX
      ? `${inbound.body.slice(0, DIGEST_LINE_MAX)}…`
      : inbound.body
  );

  const sender = senderText({
    ...inbound,
    label: Option.getOrUndefined(inbound.label),
  });

  return `- ${sender}${viaRouter(inbound)}${sealedText(inbound)} · id ${inbound.id}${inbound.delegatedTo === undefined ? "" : ` · handled by ${inbound.delegatedTo}`} · ${inbound.verified ? gist.replaceAll("\n", " ") : markedRow(gist)}`;
};

const WakeEntry = Schema.Struct({
  body: Schema.String,
  cc: Schema.optionalKey(Schema.Boolean),
  did: Schema.optional(Schema.String),
  encrypted: Schema.optional(Schema.Boolean),
  from: Schema.String,
  kind: Schema.optionalKey(Kind),
  quiet: Schema.optional(Schema.Boolean),
  relay: Schema.optional(RelaySource),
  replyTo: Schema.optional(Schema.String),
  sentBy: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  threadRouter: Schema.optional(RelaySource),
  verified: Schema.optional(Schema.Boolean),
});

const isHeld = (verdict: Verdict) =>
  Verdicts.$is("Next")(verdict) || Verdicts.$is("Later")(verdict);

const MAX_DIGEST_TICK_MS = MAIL_HOLD_MS * 0.75;

const holdTiming = (
  held: boolean,
  expiresAt: string | undefined,
  now: number,
  tick: Duration.Duration,
  window?: number
) => {
  const margin = Duration.toMillis(tick);
  const deadline = expiresAt === undefined ? Infinity : Date.parse(expiresAt);
  const due = window === undefined ? now + MAIL_HOLD_MS : now + window;

  if (!held) {
    return {};
  }

  if (window === undefined) {
    return {
      expiring: expiresDuringHold(expiresAt, now),
      holdUntil: Math.max(now, Math.min(due, deadline) - margin),
    };
  }

  return {
    expiring: now + margin >= deadline,
    holdUntil:
      deadline <= due + margin ? Math.max(now, deadline - margin) : undefined,
    notBefore: due,
  };
};

const laterWindow = (verdict: Verdict) =>
  Verdicts.$is("Later")(verdict) ? verdict.window : undefined;

const digestEntry = (mail: PendingMail) =>
  Schema.decodeUnknownOption(WakeEntry)(mail.details);

const isCc = (mail: PendingMail) =>
  Option.exists(digestEntry(mail), (entry) => entry.cc === true);

export const DIGEST_BODY_MAX = 16_000;

const digestItemLimit = (mails: readonly PendingMail[]) =>
  Math.min(
    COPY_BODY_MAX,
    Math.floor(DIGEST_BODY_MAX / Math.max(1, mails.filter(isCc).length))
  );

const digestBody = (tool: string, mail: PendingMail, max: number) =>
  mail.customType === "ratking_record_notice"
    ? ["", mail.content, ""]
    : Option.match(digestEntry(mail), {
        onNone: () => [],
        onSome: ({ body, cc, encrypted, kind, verified }) => [
          "",
          ...(mail.notice === undefined ? [] : [mail.notice, ""]),
          renderInboundBody(
            tool,
            {
              body,
              cc: cc === true,
              encrypted,
              id: mail.id,
              kind: kind ?? "message",
              verified,
            },
            cc === true ? Math.min(max, COPY_BODY_MAX) : Infinity,
            mail.canRead?.() === true
          ),
          ...(cc === true ? ["", COPY_NOTE] : []),
          "",
        ],
      });

const wakeLine = (mail: PendingMail) =>
  Option.match(digestEntry(mail), {
    onNone: () => `- id ${mail.id}`,
    onSome: (value) => {
      const gist = value.summary ?? value.body;
      const replyTo = shownId(value.replyTo);

      return `- ${senderText({ did: value.did, from: value.from, verified: value.verified })}${viaRouter(value)}${sealedText(value)} · ${(value.verified === false ? markedRow(gist) : gist.replaceAll(/\s+/gu, " ")).slice(0, DIGEST_LINE_MAX)} · id ${mail.id}${replyTo === undefined ? "" : ` · reply to ${replyTo}`}`;
    },
  });

const filterRule = (mail: PendingMail) =>
  mail.reason !== undefined &&
  Reasons.$is("lever")(mail.reason) &&
  mail.reason.rule !== undefined
    ? [mail.reason.rule]
    : [];

const heldNote = (mails: readonly PendingMail[]) => {
  const rules = [...new Set(mails.flatMap(filterRule))];

  return rules.length === 0
    ? []
    : [`Held by your filter ${rules.join(", ")}, so this did not wake you.`];
};

export const renderDigest = (
  tool: string,
  mails: readonly PendingMail[],
  variant: DigestVariant = "cc"
) => {
  const perItem = digestItemLimit(mails);

  return variant === "wake"
    ? [
        `**🐀 ${mails.every((mail) => mail.wake === true) ? "wake" : "while you were away"}** · ${mails.length}`,
        ...mails.flatMap((mail) => [
          wakeLine(mail),
          ...(mail.wake === true
            ? ["", mail.content]
            : digestBody(tool, mail, perItem)),
        ]),
        "",
        ...(mails.every((mail) => mail.wake === true)
          ? []
          : [
              ...heldNote(mails),
              `To reply: ${tool}({ action: "reply", replyTo: "<id>", summary: "...", message: "..." })`,
            ]),
      ].join("\n")
    : [
        `**🐀 ${digestLabel(digestReason(mails))}** · ${mails.length}${mails.every(isCc) ? " cc'd" : ""} since the last digest, newest first`,
        formatReason(digestReason(mails)),
        "",
        ...mails.flatMap((mail) => [
          mail.line ?? `- id ${mail.id}`,
          ...digestBody(tool, mail, perItem),
        ]),
        "",
        ...heldNote(mails),
        `To answer one: ${tool}({ action: "reply", replyTo: "<id>", summary: "...", message: "..." })`,
      ].join("\n");
};

export const digestDetails = (
  mails: readonly PendingMail[],
  variant: DigestVariant = "cc"
) => {
  const details = {
    ids: mails.map((held) => held.id),
    reason: digestReason(mails),
  };

  return variant === "wake"
    ? {
        ...details,
        reason: mails.every((mail) => mail.wake === true)
          ? WAKE_REASON
          : details.reason,
        variant,
      }
    : details;
};

export { injects } from "@rat-king/ratking-client/delivery";

const sendFields = {
  cc: Schema.optionalKey(Schema.Array(Schema.String)),
  critical: Schema.optionalKey(Schema.Boolean),
  encrypt: Schema.optionalKey(Schema.Boolean),
  kind: Schema.optionalKey(Schema.Literals(["message", "ask", "data"])),
  quiet: Schema.optionalKey(Schema.Boolean),
  replyAll: Schema.optionalKey(Schema.Boolean),
  replyTo: Schema.optionalKey(Schema.String),
  replyToDid: Schema.optionalKey(Schema.String),
  requestId: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
};

const SendRequest = Schema.Union([
  Schema.Struct({
    ...sendFields,
    body: Schema.String,
    record: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...sendFields,
    body: Schema.optionalKey(Schema.Never),
    record: LexiconRecord,
  }),
]);

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const fileLog = Logger.layer([
  Effect.gen(function* fileLogger() {
    const settings = yield* Settings;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    return yield* Logger.batched(Logger.formatJson, {
      flush: (output) =>
        appendLog(path.join(settings.state, "pi-ratking.log"), output).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.ignore
        ),
      window: 1000,
    });
  }),
]);

export const appLayer = ratKingLayer.pipe(
  Layer.provideMerge(fileLog),
  Layer.provideMerge(issuerLayer),
  Layer.provideMerge(secretStoreLayer),
  Layer.provideMerge(directoryLayer),
  Layer.provideMerge(settingsLayer),
  Layer.provideMerge(platform)
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return Schema.is(Schema.Struct({ code: Schema.Literal("EPERM") }))(error);
  }
};

const legacyName = (
  session: string,
  sessionName: (() => string | undefined) | undefined,
  interactive: boolean,
  entries: readonly NameEntryValue[],
  parentSession: string | undefined
) =>
  Effect.gen(function* selectLegacyName() {
    const given = yield* Config.option(
      Config.String(interactive ? "RATKING_NAME" : "RATKING_PRINT_NAME")
    );

    const label = yield* Config.option(Config.String("RATKING_FORK_LABEL"));

    const succeeds = yield* Config.option(Config.String("RATKING_SUCCEEDS"));

    const fork = parentSession !== undefined && parentSession !== session;

    const successor = fork && Option.contains(succeeds, parentSession);

    const configured = fork
      ? yield* loadPiSettings().pipe(Effect.option)
      : Option.none();

    const reserved: ReservedValue = configured.pipe(
      Option.map((settings) => settings.reserved),
      Option.getOrElse(() => ({}))
    );

    const parent = Option.fromNullishOr(
      parentEntry(entries, parentSession)
    ).pipe(Option.map((entry) => canonicalName(reserved, entry.name)));

    const selected = chooseName({
      entries: interactive ? entries : [],
      env: fork
        ? given.pipe(Option.map((name) => canonicalName(reserved, name)))
        : given,
      fork,
      label: forkLabel(label, sessionName?.(), session),
      parent,
      parentSession,
      session,
      succeeds: Option.getOrUndefined(succeeds),
    });

    const provider = yield* ConfigProvider.ConfigProvider;

    const muster = yield* provider.load(["MUSTER"]).pipe(
      Effect.map((node) => node !== undefined),
      Effect.orElseSucceed(() => true)
    );

    const auto =
      interactive && !fork && Option.isNone(selected.name) && !muster;

    const choice: NameChoice = auto
      ? {
          derived: true,
          name: Option.some(autoName(session)),
          source: "interactive" as const,
        }
      : selected;

    return {
      choice,
      disabled: Option.contains(given, "off"),
      nameless:
        Option.isNone(choice.name) &&
        !entries.some(
          (entry) => entry.session === session && entry.source === "default"
        ),
      succeeds: Option.getOrUndefined(succeeds),
      successor: successor && choice.source === "env",
    };
  });

const t3Name = (thread: string, cwd: string) =>
  threadName(thread, cwd).pipe(
    Effect.map((name) => ({
      choice: { name, source: "env" } satisfies NameChoice,
      disabled: false,
      nameless: Option.isNone(name),
      succeeds: undefined,
      successor: false,
    }))
  );

export const collectFacts = (
  session: string,
  sessionName?: () => string | undefined,
  interactive = true,
  entries: readonly NameEntryValue[] = [],
  parentSession?: string,
  mode?: string,
  cwd: string = process.cwd()
) =>
  Effect.gen(function* sessionFacts() {
    const path = yield* Path.Path;

    const thread =
      mode === "rpc"
        ? yield* Config.option(Config.String("T3CODE_THREAD_ID"))
        : Option.none<string>();

    const naming = yield* Option.match(thread, {
      onNone: () =>
        legacyName(session, sessionName, interactive, entries, parentSession),
      onSome: (id) => t3Name(id, cwd),
    });

    const choice: NameChoice = naming.choice;
    const env = choice.name;

    const paneId = interactive
      ? yield* Config.option(Config.String("HERDR_PANE_ID"))
      : Option.none<string>();

    const pane = Option.isSome(paneId)
      ? yield* paneLabel(paneId.value)
      : Option.none<string>();

    const owner = yield* resolveTurnOwner();

    const restartGate = yield* Config.option(
      Config.String("MUSTER_RESTART_GATE")
    );

    return {
      alive,
      ancestors: () => ancestorsOf(process.pid, parentOfProcess),
      derived: choice.derived === true,
      disabled: naming.disabled,
      env,
      fork: choice.fork,
      label: () =>
        Option.orElse(
          Option.filter(
            Option.fromNullishOr(sessionName?.()),
            (name) => name.trim() !== ""
          ),
          () => pane
        ),
      nameless: naming.nameless,
      owner,
      pane,
      parent: choice.parent,
      pid: process.pid,
      reads: interactive || Option.isSome(env),
      restartGate: restartGate.pipe(
        Option.filter((gate) => gate !== ""),
        Option.getOrUndefined
      ),
      session,
      source: choice.source,
      succeeds: naming.succeeds,
      successor: naming.successor,
      t3: Option.isSome(thread),
      t3Thread: thread.pipe(
        Option.map((id) => ({ cwd, thread: id })),
        Option.getOrUndefined
      ),
      via: () =>
        `${Option.fromNullishOr(sessionName?.()).pipe(
          Option.filter((name) => name.trim() !== ""),
          Option.getOrElse(() => path.basename(process.cwd()))
        )} (${session.slice(0, 8)})`,
    } satisfies NamedFacts;
  }).pipe(Effect.provide(NodeServices.layer));

const routeDetails = (inbound: Inbound) => {
  const details: Pick<
    Inbound,
    "delegatedFor" | "delegatedTo" | "originalId" | "threadRouter"
  > = {};

  if (inbound.delegatedFor !== undefined) {
    Object.assign(details, {
      delegatedFor: inbound.delegatedFor,
      originalId: inbound.originalId,
    });
  }

  if (inbound.delegatedTo !== undefined) {
    Object.assign(details, { delegatedTo: inbound.delegatedTo });
  }

  if (inbound.threadRouter !== undefined) {
    Object.assign(details, { threadRouter: inbound.threadRouter });
  }

  return details;
};

export const inboundDetails = (
  inbound: Inbound,
  settled: boolean,
  canRead?: boolean
) => ({
  ...routeDetails(inbound),
  body: inbound.body,
  canRead,
  cc: inbound.cc,
  ccNames: inbound.ccNames,
  did: inbound.did,
  encrypted: inbound.encrypted,
  from: inbound.from,
  id: inbound.id,
  kind: inbound.kind,
  label: Option.getOrUndefined(inbound.label),
  quiet: inbound.quiet,
  reason: deliveryReason(inbound),
  relay: inbound.relay,
  replyTo: Option.getOrUndefined(inbound.replyTo),
  sentBy: inbound.sentBy,
  settled,
  summary: Option.getOrUndefined(inbound.summary),
  thread: inbound.thread,
  to: inbound.to,
  verified: inbound.verified,
  via: inbound.via,
});

const noticeDetails = ({ did, from, id, verified }: InboundRecord) =>
  verified ? { did, from, id } : { did, from, id, verified };

const toolResult = (result: ToolText) => {
  const content = [{ text: result.text, type: "text" as const }];

  return result.isError
    ? { content, details: result.details, isError: true as const }
    : { content, details: result.details };
};

export const executeToolWithLiveness = async (
  initial: string,
  action: (report: ProgressReport) => Effect.Effect<ToolText>,
  update: (progress: ToolText) => void
): Promise<ToolText> => {
  update(toolProgress(initial));

  return await Effect.runPromise(withToolLiveness(initial, action, update));
};

type Services = Layer.Success<typeof appLayer>;

type Runtime = ManagedRuntime.ManagedRuntime<Services, NotConfigured>;

type DrainedReader = "live" | "send-only";

export interface SessionStart {
  readonly classifyJev?: ClassifyJev;
  readonly digestTickMillis?: number;
  readonly exitDrained?: (reader: DrainedReader) => void;
  readonly hasPendingMessages?: () => boolean;
  readonly isIdle?: () => boolean;
  readonly onStarted?: () => void;
  readonly turnCount?: number;
  readonly rememberTurn?: (n: number) => void;
  readonly interactive?: boolean;
  readonly mode?: string;
  readonly connectionName?: string;
  readonly onReaderState?: (reader: ReaderState) => void;
  readonly names?: readonly NameEntryValue[];
  readonly parentNotice?: string | undefined;
  readonly parentSession?: string | undefined;
  readonly rememberName?: (entry: NameEntryValue) => void;
  readonly shownTurns?: readonly string[];
  readonly rememberShownTurn?: (key: string) => void;
  readonly session: string;
  readonly sessionName?: () => string | undefined;
  readonly status?: (text: string | undefined) => void;
  readonly warn: (message: string) => void;
}

export interface PiHost {
  readonly showWaiting?: NonNullable<SessionFacts["showWaiting"]>;
  readonly noteSettledRecord?: (id: string, type: string) => void;
  readonly onBeforeAgentStart?: (handler: () => void) => void;
  readonly onAgentStart?: (handler: () => Promise<void>) => void;
  readonly recovering?: () => boolean;
  readonly onAgentSettled?: (
    handler: (aborted: boolean) => Promise<void>
  ) => void;
  readonly onAgentEnd?: (
    handler: (messages: readonly unknown[]) => Promise<void>
  ) => void;
  readonly onApproval?: (handler: () => Promise<void>) => void;
  readonly events: EventBus;
  readonly onMessageShown?: (handler: (id: string) => void) => void;
  readonly onTurnEnd?: (handler: () => void) => void;
  readonly shownInSession?: () => ReadonlySet<string>;
  readonly toolRegistered?: (name: string) => boolean;
  readonly registerMessageRenderer: ExtensionAPI["registerMessageRenderer"];
  readonly registerTool: ExtensionAPI["registerTool"];
  readonly sendMessage: ExtensionAPI["sendMessage"];
  readonly onSessionStart: (
    handler: (start: SessionStart) => Promise<void>
  ) => void;
  readonly onSessionEnd: (handler: () => Promise<void>) => void;
  readonly registerCommand?: (
    name: string,
    command: {
      readonly description: string;
      readonly handler: (
        args: string,
        print: (line: string) => void
      ) => Promise<void>;
    }
  ) => void;
}

interface MailDispatch {
  readonly mail: ReturnType<typeof inbox>;
  readonly send: PiHost["sendMessage"];
}

const noEntries = (): readonly SessionEntry[] => [];

export const piHost = (pi: ExtensionAPI): PiHost => {
  let history = noEntries;
  let shown = shownCursor();

  return {
    events: pi.events,
    noteSettledRecord: (id, type) => {
      pi.appendEntry("ratking.record.settled", { id, type });
    },
    onAgentEnd: (handler) => {
      pi.on("agent_end", async (event) => {
        await handler(event.messages);
      });
    },
    onAgentSettled: (handler) => {
      pi.on("agent_settled", async (event) => {
        await handler(event.aborted);
      });
    },
    onAgentStart: (handler) => {
      pi.on("agent_start", handler);
    },
    onApproval: (handler) => {
      pi.on("ui_prompt_start", async (event) => {
        if (event.kind === "confirm") {
          await handler();
        }
      });
    },
    onBeforeAgentStart: (handler) => {
      pi.on("before_agent_start", handler);
    },
    onMessageShown: (handler) => {
      pi.on("message_end", (event) => {
        for (const id of shownIds(event.message)) {
          handler(id);
        }
      });
    },
    onSessionEnd: (handler) => {
      pi.on("session_shutdown", handler);
    },
    onSessionStart: (handler) => {
      pi.on("session_start", async (_event, ctx) => {
        history = () => ctx.sessionManager.getEntries();
        shown = shownCursor();
        const entries = ctx.sessionManager.getEntries();
        const names = parseNameEntries(entries);
        const session = ctx.sessionManager.getSessionId();

        const warn = (message: string) => {
          ctx.ui.notify(message, "warning");
        };

        let parentNotice: string | undefined;

        const parentSession = await Effect.runPromise(
          parentSessionId(
            ctx.sessionManager.getHeader()?.parentSession,
            session,
            names,
            (message) => {
              parentNotice = message;
              warn(message);
            }
          ).pipe(
            Effect.provide(NodeServices.layer),
            Effect.map(Option.getOrUndefined)
          )
        );

        const Counter = Schema.Struct({ n: Schema.Int });

        let turnCount = 0;

        for (const entry of entries) {
          if (entry.type === "custom" && entry.customType === "ratking.turn") {
            const data = Schema.decodeUnknownOption(Counter)(entry.data);

            if (Option.isSome(data)) {
              turnCount = Math.max(turnCount, data.value.n);
            }
          }
        }

        const start: SessionStart = {
          classifyJev: piClassifier(ctx.modelRegistry),
          hasPendingMessages: () => ctx.hasPendingMessages(),
          interactive: interactiveSession(ctx),
          isIdle: () => ctx.isIdle(),
          mode: ctx.mode,
          names,
          parentNotice,
          parentSession,
          rememberName: (entry) => {
            pi.appendEntry(NAME_ENTRY, entry);
          },
          rememberShownTurn: (key) => {
            pi.appendEntry(TURN_SHOWN_ENTRY, { key });
          },
          rememberTurn: (n) => {
            pi.appendEntry("ratking.turn", { n });
          },
          session,
          sessionName: () => pi.getSessionName(),
          shownTurns: shownTurnKeys(ctx.sessionManager.getEntries()),
          status: (text) => {
            ctx.ui.setStatus("ratking", text);
          },
          turnCount,
          warn,
        };

        if (ctx.mode !== "print") {
          Object.assign(start, {
            exitDrained: (reader: DrainedReader) => {
              pi.appendEntry("ratking.reader.exit", {
                reader,
                reason: "drained",
              });
              ctx.shutdown();
            },
          });
        }

        await handler(start);
      });
    },
    onTurnEnd: (handler) => {
      pi.on("turn_end", () => {
        handler();
      });
    },
    recovering: () => recovering(history()),
    registerCommand: (name, command) => {
      pi.registerCommand(name, {
        description: command.description,
        handler: async (args, ctx) => {
          await command.handler(args, (line) => {
            ctx.ui.notify(line, "info");
          });
        },
      });
    },
    registerMessageRenderer: (customType, renderer) => {
      pi.registerMessageRenderer(customType, renderer);
    },
    registerTool: (tool) => {
      pi.registerTool(tool);
    },
    sendMessage: (message, delivery) => {
      pi.sendMessage(message, delivery);
    },
    showWaiting: waitingDisplay(
      () => history,
      (message, options) => {
        pi.sendMessage(message, options);
      }
    ),
    shownInSession: () => shown(history()),
    toolRegistered: (name) => {
      try {
        return pi.getAllTools().some((registered) => registered.name === name);
      } catch {
        return false;
      }
    },
  };
};

type TurnAction = Pick<typeof ToolParams.Type, "action" | "wait">;

export const withTurnWait = <A, E, R>(
  turns: TurnReporter | undefined,
  params: TurnAction,
  action: Effect.Effect<A, E, R>
) =>
  params.action === "ask" && params.wait === true && turns !== undefined
    ? turns.waitForReply(action)
    : action;

export interface ExtensionOptions {
  readonly drainClock?: DrainClock;
  readonly drainSetting?: Effect.Effect<string>;
  readonly shell?: ShellIdentity;
  readonly layer: Layer.Layer<Services, NotConfigured>;
  readonly facts: (
    session: string,
    sessionName?: () => string | undefined,
    interactive?: boolean,
    entries?: readonly NameEntryValue[],
    parentSession?: string,
    mode?: string
  ) => Effect.Effect<NamedFacts, Config.ConfigError>;
  readonly tool: Effect.Effect<string>;
}

const notRunning = (cause: Cause.Cause<NotConfigured>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "Rat King is not running in this Pi; use /ratking connect",
    onSome: (error) => error.reason,
  });

const forwardSend = (request: typeof SendRequest.Type) =>
  Effect.gen(function* forward() {
    const ratking = yield* RatKing;

    if (request.record !== undefined) {
      yield* requireDeskEncryption(request.record.$type, request.encrypt).pipe(
        Effect.mapError(
          (error) =>
            new NotDelivered({
              code: "NotAttempted",
              reason: deskRecordNeedsEncryptText(error),
            })
        )
      );
    }

    const body = request.record ?? request.body;

    const options: SendOptions & { readonly replyAll: boolean } = {
      cc: request.cc ?? [],
      ccOnPurpose: true,
      kind: request.kind ?? "message",
      replyAll: request.replyAll ?? true,
    };

    if (request.critical !== undefined) {
      Object.assign(options, { critical: request.critical });
    }

    if (request.quiet === true) {
      Object.assign(options, { quiet: true });
    }

    if (request.encrypt !== undefined) {
      Object.assign(options, { encrypt: request.encrypt });
    }

    if (request.thread !== undefined) {
      Object.assign(options, { thread: request.thread });
    }

    if (request.summary !== undefined) {
      Object.assign(options, { summary: request.summary });
    }

    if (request.replyToDid !== undefined) {
      if (request.replyTo === undefined) {
        return yield* new NotDelivered({
          code: "NotAttempted",
          reason: "replyToDid requires replyTo",
        });
      }

      Object.assign(options, {
        replyTo: { messageId: request.replyTo, senderDid: request.replyToDid },
      });
    }

    const delivered =
      request.replyTo === undefined || request.replyToDid !== undefined
        ? yield* ratking.send(request.to ?? "", body, options)
        : yield* ratking.reply(request.replyTo, body, {
            ...options,
            to: request.to,
          });

    const result = {
      id: delivered.id,
      requestId: request.requestId,
      seq: delivered.seq,
      status: "delivered",
      to: delivered.to,
    } as const;

    if (delivered.presence !== undefined) {
      Object.assign(result, { presence: delivered.presence });
    }

    if (delivered.hint !== undefined) {
      Object.assign(result, { hint: delivered.hint });
    }

    return result;
  }).pipe(
    Effect.catchTags({
      AskFailed: (error) =>
        Effect.succeed({
          code: error.code,
          reason: error.reason,
          requestId: request.requestId,
          status: "not-delivered",
        } as const),
      NotDelivered: (error) =>
        Effect.succeed({
          code: error.code,
          reason: notDeliveredText(error),
          requestId: request.requestId,
          status: "not-delivered",
        } as const),
      Queued: (queued) =>
        Effect.succeed({
          code: queued.code,
          id: queued.id,
          reason: queuedText(queued),
          requestId: request.requestId,
          status: "queued",
          to: queued.to,
        } as const),
      QuietAsk: (error) =>
        Effect.succeed({
          code: error.code,
          reason: notDeliveredText(error),
          requestId: request.requestId,
          status: "not-delivered",
        } as const),
    })
  );

const parameters = Type.Object({
  action: Type.Union(
    ToolParams.fields.action.literals.map((action) => Type.Literal(action)),
    {
      description:
        "send, ask (returns immediately; the reply arrives as a message), reply, read (full body of recent local mail by id), handled (confirm a relayed original id), pending, list, status, claim (retry a blocked lease once), retire (retire this Pi's own name, optionally naming a successor, and stop its reader). handover and cancel are refused on Rat King.",
    }
  ),
  all: Type.Optional(
    Type.Boolean({ description: "List all names, including retired names." })
  ),
  allowSecret: Type.Optional(
    Type.Boolean({
      description:
        "Deliberately send a credential, sealed. Requires encrypt: true; the use is logged without the value, but your session transcript can retain the plaintext. Prefer a secret reference (its secret-store name, sc fetch).",
    })
  ),
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        content: Type.String(),
        language: Type.Optional(Type.String()),
        name: Type.String(),
        type: Type.Union([
          Type.Literal("file"),
          Type.Literal("snippet"),
          Type.Literal("context"),
        ]),
      })
    )
  ),
  cc: Type.Optional(
    Type.Array(
      Type.String({
        description:
          "Additional recipient names for send, ask and reply. A cc gets a quiet copy and does not wake.",
      })
    )
  ),
  ccOnPurpose: Type.Optional(
    Type.Boolean({
      description:
        "Send even though the message or summary addresses a cc'd name. A cc gets a quiet copy and does not wake.",
    })
  ),
  critical: Type.Optional(Type.Boolean()),
  cursor: Type.Optional(
    Type.String({
      description: "Continue a directory page with the same filters.",
    })
  ),
  cwd: Type.Optional(
    Type.String({ description: "Not supported: Rat King addresses by name." })
  ),
  delegate: Type.Optional(Type.String()),
  dueBy: Type.Optional(
    Type.Number({
      description:
        "Optional ask deadline as Unix milliseconds. One quiet nudge; the ask stays open.",
    })
  ),
  encrypt: Type.Optional(
    Type.Boolean({
      description:
        "End-to-end encrypt this send, ask or reply. Use it for customer data or private transcripts; credentials are refused even when encrypted (see allowSecret). Default: signed plaintext, readable by observers.",
    })
  ),
  exempt: Type.Optional(Type.Array(Type.String(), { maxItems: 16 })),
  focus: Type.Optional(Type.Boolean({ description: "Unused." })),
  id: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ maximum: 200, minimum: 1 })),
  match: Type.Optional(Type.String()),
  message: Type.Optional(
    Type.String({ description: "Message text for send, ask or reply." })
  ),
  messageId: Type.Optional(
    Type.String({ description: "Accepted for compatibility; unused." })
  ),
  name: Type.Optional(Type.String()),
  note: Type.Optional(Type.String({ maxLength: 120 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  op: Type.Optional(
    Type.Union(["add", "remove", "list", "test"].map((op) => Type.Literal(op)))
  ),
  openProjectPaneIfMissing: Type.Optional(
    Type.Boolean({ description: "Not available on Rat King." })
  ),
  prefs: Type.Optional(
    Type.Unknown({
      description:
        "Replace private preferences. Jev now/later are decimals 0..1.",
    })
  ),
  quiet: Type.Optional(
    Type.Boolean({
      description:
        "Deliver without waking: the recipient sees it on their next turn, individually or in a digest. Not for asks.",
    })
  ),
  record: Type.Optional(
    Type.Unknown({ description: "Record content, validated before sending." })
  ),
  replyAll: Type.Optional(
    Type.Boolean({
      description:
        "Reply to all thread participants by default; false answers only the sender.",
    })
  ),
  replyTo: Type.Optional(
    Type.String({
      description: "Message id to answer, from the inbound message.",
    })
  ),
  retryOf: Type.Optional(
    Type.String({ description: "Accepted for compatibility; unused." })
  ),
  rule: Type.Optional(Type.Unknown()),
  status: Type.Optional(
    Type.Union(
      [
        Type.Literal("available"),
        Type.Literal("busy"),
        Type.Literal("dnd"),
        Type.Literal("live"),
        Type.Literal("idle"),
        Type.Literal("retired"),
        Type.Array(
          Type.Union([
            Type.Literal("live"),
            Type.Literal("idle"),
            Type.Literal("retired"),
          ])
        ),
      ],
      {
        description:
          "For list: live, idle, retired, or an array. Live/idle inspect up to 200 candidates per page. For attention: available, busy, dnd.",
      }
    )
  ),
  successor: Type.Optional(
    Type.String({
      description:
        "For retire: the Rat King name that replaces this one. Senders to the retired name are told to use it.",
    })
  ),
  summary: Type.Optional(
    Type.String({
      description: `One-line concise summary of the message (at most 280 characters; longer is trimmed and the full text leads the message), shown first on phones and in compact views. Include it on every send, ask or reply; lead with the point or the ask. ${summarySubjectGuidance}`,
    })
  ),
  supersedes: Type.Optional(
    Type.String({ description: "Accepted for compatibility; unused." })
  ),
  thread: Type.Optional(
    Type.String({
      description:
        "Conversation root or explicit thread key. Thread actions target the router with to:.",
    })
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({
      description: "Bound for explicit wait: true, in seconds; default 600.",
      maximum: 600,
      minimum: 1,
    })
  ),
  to: Type.Optional(Type.String({ description: "Target Rat King name." })),
  type: Type.Optional(
    Type.String({ description: "Agent-graph NSID for action record." })
  ),
  until: Type.Optional(
    Type.String({ description: "Attention expiry as an ISO datetime." })
  ),
  wait: Type.Optional(
    Type.Boolean({
      description:
        "Only for scripts: explicitly block for a reply. Use the default async ask for agents.",
    })
  ),
});

const idle = () => true;

const piIdle = (start: SessionStart) =>
  (start.isIdle?.() ?? true) && start.hasPendingMessages?.() !== true;

const ignoreFilterHit = (_verdict: Verdict | undefined): Effect.Effect<void> =>
  Effect.void;

export const ratkingExtension = (options: ExtensionOptions) =>
  async function piRatking(pi: PiHost) {
    const tool = await Effect.runPromise(options.tool);

    const exitSetting = await Effect.runPromise(
      options.drainSetting ?? Effect.succeed("")
    );

    let exitWindow: number | null | undefined;

    const knownLabels = recentMap<string, string>(2048);
    const identityNotices = new Set<string>();
    let ownName: string | undefined;
    let ownLabel: () => Option.Option<string> = Option.none;

    const labels: Labels = (name) =>
      name === ownName
        ? Option.getOrUndefined(ownLabel())
        : knownLabels.get(name);

    pi.registerMessageRenderer(
      "ratking_message",
      (message, renderOptions, theme) =>
        messageView({
          details: message.details,
          expanded: renderOptions.expanded,
          labels,
          theme,
          tool,
        })
    );

    const renderDigestMessage: Parameters<
      PiHost["registerMessageRenderer"]
    >[1] = (message, renderOptions, theme) =>
      digestView({
        content: Schema.is(Schema.String)(message.content)
          ? message.content
          : message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
        details: message.details,
        expanded: renderOptions.expanded,
        labels,
        theme,
        tool,
      });

    pi.registerMessageRenderer(DIGEST_MESSAGE, renderDigestMessage);
    pi.registerMessageRenderer(WAKE_MESSAGE, renderDigestMessage);
    pi.registerMessageRenderer(
      "ratking_record_notice",
      (message, renderOptions, theme) =>
        recordView({
          content: Schema.is(Schema.String)(message.content)
            ? message.content
            : message.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n"),
          details: message.details,
          expanded: renderOptions.expanded,
          labels,
          theme,
        })
    );

    let runtime = Option.none<Runtime>();
    let currentStart: SessionStart | undefined;
    let starts = 0;
    let shadow: ReturnType<typeof shadowReader> | undefined;
    let turns: TurnReporter | undefined;
    let turnSource = Deferred.makeUnsafe<Option.Option<TurnReporter>>();

    Deferred.doneUnsafe(turnSource, Exit.succeed(Option.none()));
    let passLauncher: PassLauncher["Service"] | undefined;
    let passScope: Scope.Closeable | undefined;
    const passGate = Semaphore.makeUnsafe(1);

    const ready = () =>
      Option.isSome(runtime) && runtime.value.cachedContext !== undefined;

    const reportTurn = async (
      select: (
        reporter: TurnReporter
      ) => Effect.Effect<void, never, RatKing | Settings>
    ) => {
      const reporter = await Effect.runPromise(Deferred.await(turnSource));

      if (Option.isSome(reporter) && Option.isSome(runtime)) {
        await runtime.value.runPromiseExit(select(reporter.value));
      }
    };

    let busy = false;

    pi.onApproval?.(async () => {
      await reportTurn((reporter) => reporter.approval());
    });
    const acknowledgments = new Map<string, Effect.Effect<void>>();
    const controlRecords = new Map<string, string>();
    const carrying = new Map<string, UnopenedLine["told"]>();
    let unopened: UnopenedNotice | undefined;
    let clock: Clock.Clock | undefined;
    let isIdle = idle;
    let digestTick = DIGEST_TICK;
    const sweeps: (() => void)[] = [];
    let drain: ReturnType<typeof watchDrain> | undefined;
    let drainRelease: Promise<void> | undefined;
    let drainReader: DrainedReader | undefined;
    let inboxDrained = false;
    let hadLease = false;
    let activity = 0;

    const resetDrain = () => {
      activity += 1;
      drain?.reset();
    };

    const updateDrainReader = (reader: ReaderState) => {
      if (ReaderState.$is("Live")(reader)) {
        hadLease = true;
        drainReader = "live";
      } else {
        inboxDrained = false;
        drainReader =
          !hadLease &&
          ReaderState.$is("SendOnly")(reader) &&
          reader.reason === heldReason(reader.name)
            ? "send-only"
            : undefined;
      }

      drain?.check();
    };

    const consume = (id: string) => {
      const type = controlRecords.get(id);

      if (type !== undefined) {
        controlRecords.delete(id);
        pi.noteSettledRecord?.(id, type);
      }

      const ack = acknowledgments.get(id);

      if (Option.isSome(runtime) && ack !== undefined) {
        acknowledgments.delete(id);
        void runtime.value.runPromiseExit(ack);
      }

      drain?.check();
    };

    const showPending = (
      send: MailDispatch["send"],
      pending: PendingMail,
      delivery: FlushDelivery
    ) => {
      const rendered = pending.presentation?.() ?? pending;

      send(
        {
          content: rendered.content,
          customType: pending.customType ?? MAIL_MESSAGE,
          details: rendered.details,
          display: true,
        },
        delivery
      );
    };

    const withNotes = (
      message: Parameters<MailDispatch["send"]>[0]
    ): Parameters<MailDispatch["send"]>[0] => {
      const { content, customType } = message;

      if (
        !Schema.is(Schema.String)(content) ||
        (customType !== MAIL_MESSAGE && customType !== DIGEST_MESSAGE)
      ) {
        return message;
      }

      const ids = shownIds({ ...message, role: "custom" });

      const late = Option.fromNullishOr(clock).pipe(
        Option.flatMap((at) => lateLine(ids, at.currentTimeMillisUnsafe()))
      );

      const line = Option.fromNullishOr(unopened).pipe(
        Option.flatMap((notice) => notice.take())
      );

      const [first] = ids;

      if (first !== undefined && Option.isSome(line)) {
        carrying.set(first, line.value.told);
      }

      const notes = [late, line.pipe(Option.map(({ text }) => text))].flatMap(
        (note) => Option.toArray(note)
      );

      return notes.length === 0
        ? message
        : { ...message, content: underHeader(content, notes) };
    };

    const dispatch: MailDispatch = {
      mail: inbox({
        digest: (mails, variant, delivery = DISPLAY_ONLY) => {
          const budget = digestItemLimit(mails);

          const inline = mails.filter((pending) => {
            if (
              Option.exists(
                digestEntry(pending),
                (entry) =>
                  (entry.encrypted !== false ||
                    (entry.cc === true && pending.canRead?.() !== true)) &&
                  renderInboundBody(tool, {
                    ...entry,
                    cc: entry.cc === true,
                    id: pending.id,
                    kind: entry.kind ?? "message",
                    verified: entry.verified,
                  }).length > budget
              )
            ) {
              showPending(dispatch.send, pending, delivery);

              return false;
            }

            return true;
          });

          if (inline.length === 0) {
            return;
          }

          const itemLimit = digestItemLimit(inline);
          dispatch.send(
            {
              content: renderDigest(tool, inline, variant),
              customType: DIGEST_MESSAGE,
              details: {
                ...digestDetails(inline, variant),
                messages: inline.map(
                  (held) =>
                    held.presentation?.(itemLimit).details ?? held.details
                ),
              },
              display: true,
            },
            delivery
          );
        },
        show: (pending, deliverAs, triggerTurn = deliverAs !== "nextTurn") => {
          showPending(dispatch.send, pending, { deliverAs, triggerTurn });
        },
      }),
      send: (message, delivery) => {
        if (delivery?.triggerTurn === true) {
          shadow?.offer({ ...message, role: "custom" });
          resetDrain();
        }

        pi.sendMessage(withNotes(message), delivery);
        drain?.check();

        for (const run of sweeps) {
          run();
        }
      },
    };

    const { mail } = dispatch;

    const turnMail = turnInbox(
      {
        consume,
        show: (pending) => {
          dispatch.send(
            {
              content: pending.content,
              customType: MAIL_MESSAGE,
              details: pending.details,
              display: true,
            },
            { deliverAs: "nextTurn", triggerTurn: false }
          );
        },
        take: (pending, hold) => {
          if (hold === "steer") {
            mail.take(pending, isIdle() ? "followUp" : "steer");
          } else {
            mail.take(pending, hold);
          }
        },
      },
      () => ownName
    );

    const wakes = inbox({
      digest: (mails) => {
        const message = {
          content: renderDigest(tool, mails, "wake"),
          customType: WAKE_MESSAGE,
          details: {
            ...digestDetails(mails, "wake"),
            messages: mails.map((held) => held.details),
          },
        };

        shadow?.offer({ ...message, role: "custom" });
        flushWake(
          { events: pi.events, sendMessage: dispatch.send },
          message,
          mails.map((held) => held.id).join(":")
        );
      },
      show: (pending, deliverAs) => {
        dispatch.send(
          {
            content: renderDigest(tool, [pending], "wake"),
            customType: WAKE_MESSAGE,
            details: {
              ...digestDetails([pending], "wake"),
              messages: [pending.details],
            },
            display: true,
          },
          { deliverAs, triggerTurn: deliverAs !== "nextTurn" }
        );
      },
    });

    const markShown = (id: string) => {
      mail.shown(id);
      wakes.shown(id);
      turnMail.shown(id);
      consume(id);

      const told = carrying.get(id);

      if (told !== undefined && Option.isSome(runtime)) {
        carrying.delete(id);
        void runtime.value.runPromiseExit(told);
      }
    };

    const inSession = () => pi.shownInSession?.() ?? new Set<string>();

    const sweep = () => {
      const shown = inSession();

      for (const id of shownPending(shown, [
        acknowledgments.keys(),
        carrying.keys(),
        controlRecords.keys(),
        mail.ids(),
        wakes.ids(),
        turnMail.ids(),
      ])) {
        markShown(id);
      }

      if (shown.size > 0) {
        drain?.check();
      }
    };

    sweeps.push(sweep);

    pi.onTurnEnd?.(() => {
      mail.flushHeld(0, true);
      sweep();
    });

    pi.onAgentStart?.(async () => {
      shadow?.startTurn();
      resetDrain();
      sweep();
      busy = true;
      const recovery = turns?.holding() === true && pi.recovering?.() === true;
      await reportTurn((reporter) => reporter.working(recovery));
    });

    pi.onAgentEnd?.(async (messages) => {
      shadow?.endTurn(messages);
      mail.flushHeld(0, true);
      sweep();
      busy = false;
      wakes.flushNext();
      const endings = turnEndings(messages);
      await reportTurn((reporter) => reporter.ended(endings));

      if (pi.onAgentSettled === undefined) {
        await reportTurn((reporter) => reporter.settled(false));
      }
    });

    pi.onAgentSettled?.(async (aborted) => {
      drain?.check();
      await reportTurn((reporter) => reporter.settled(aborted));

      if (turns?.holding() === true) {
        void reportTurn((reporter) => reporter.release());
      }
    });

    pi.onBeforeAgentStart?.(() => {
      resetDrain();
      sweep();
      busy = true;
      mail.flushNext();
      mail.flushHeld(0, true, NEXT_TURN_DELIVERY);
    });

    pi.onMessageShown?.((id) => {
      if (pi.shownInSession === undefined || inSession().has(id)) {
        markShown(id);
      }
    });

    const digestTicks = Effect.suspend(() =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.sync(() => {
            mail.tick(now);
            mail.flushHeld(now);
            wakes.tick(now);
            drain?.check();
          })
        ),
        Effect.repeat(Schedule.spaced(digestTick)),
        Effect.forkScoped,
        Effect.asVoid
      )
    );

    const rememberControl = (inbound: Parameters<Deliver>[0]) => {
      const type =
        "record" in inbound ? inbound.record.$type : recordType(inbound.body);

      if (CONTROL_RECORD_TYPES.includes(type)) {
        controlRecords.set(inbound.id, type);
      }
    };

    let recordHit = ignoreFilterHit;

    const observeShadow = (
      inbound: Inbound | InboundRecord,
      now: number,
      verdict?: Verdict
    ) => {
      shadow?.observe(inbound, verdict?._tag ?? null, now);
    };

    const deliverRecord = Effect.fn("RatKing.deliverRecord")(
      function* deliverRecord(
        inbound: InboundRecord,
        settled: boolean,
        now: number
      ) {
        pi.events.emit(RECORD_EVENT, {
          did: inbound.did,
          from: inbound.from,
          id: inbound.id,
          record: inbound.record,
          ...Option.match(inbound.replyTo, {
            onNone: () => ({}),
            onSome: (replyTo) => ({ replyTo }),
          }),
          verified: inbound.verified,
        });

        const filtered = settled ? undefined : recordRuleVerdict(inbound, now);
        const quiet = filtered?._tag === "Next" || filtered?._tag === "Later";

        yield* recordHit(filtered);

        if (inbound.record.$type === WAKE_RECORD) {
          receiveWake(
            {
              consume,
              observe: (verdict) => {
                observeShadow(inbound, now, verdict);
              },
              take: quiet ? mail.take : wakes.take,
              withdraw: wakes.withdraw,
            },
            inbound,
            settled,
            now,
            filtered
          );

          if (!busy && !quiet && filtered?._tag !== "Never") {
            wakes.flushNext();
          }

          return;
        }

        observeShadow(inbound, now, filtered);

        if (filtered?._tag === "Never") {
          consume(inbound.id);

          return;
        }

        if (inbound.record.$type === "sh.mschf.agentgraph.turn") {
          turnMail.receive(inbound, settled, filtered);

          return;
        }

        const body = JSON.stringify(inbound.record);

        if (
          !settled &&
          (Option.isSome(decodeAgentGraphBody(body)) ||
            (quiet &&
              recordNotice({ ...inbound, body }, settled) !== undefined))
        ) {
          const { levers: _levers, ...recordInbound } = inbound;

          const message: Inbound = {
            ...recordInbound,
            body,
            cc: false,
            kind: "data",
            label: Option.none(),
            summary: Option.none(),
          };

          mail.take(
            {
              coalesce: quiet,
              content: renderInbound(tool, message),
              details: inboundDetails(message, settled),
              ...holdTiming(quiet, message.expiresAt, now, digestTick),
              id: message.id,
            },
            quiet ? "nextTurn" : "steer"
          );

          return;
        }

        const notice = recordNotice({ ...inbound, body }, settled);

        if (notice === undefined) {
          consume(inbound.id);
        } else {
          dispatch.send(
            {
              content: notice,
              customType: "ratking_record_notice",
              details: noticeDetails(inbound),
              display: true,
            },
            { deliverAs: "followUp", triggerTurn: false }
          );
        }
      }
    );

    const dataListenersLoaded = () => pi.toolRegistered?.(tool) ?? true;

    const announceArrival = (inbound: Inbound) => {
      const notice =
        inbound.kind === "data" ? recordNotice(inbound, false) : undefined;

      const unrendered = !injects(inbound, false);
      const claim = { taken: false };

      pi.events.emit(
        MESSAGE_EVENT,
        unrendered
          ? {
              ...inboundDetails(inbound, false),
              claim: () => {
                claim.taken = true;
              },
            }
          : inboundDetails(inbound, false)
      );

      const unclaimedWithoutListeners =
        unrendered && !claim.taken && !dataListenersLoaded();

      return {
        notice,
        surfaces: injects(inbound, false) || unclaimedWithoutListeners,
      };
    };

    const deliver: Deliver = (inbound, settled, ack, canRead) =>
      Effect.gen(function* deliverMail() {
        const now = yield* Clock.currentTimeMillis;
        rememberControl(inbound);

        if (ack !== undefined) {
          acknowledgments.set(inbound.id, ack);
        }

        resetDrain();

        if (inSession().has(inbound.id)) {
          consume(inbound.id);

          return;
        }

        if (
          !("record" in inbound) &&
          inbound.verified &&
          Option.isSome(inbound.label)
        ) {
          knownLabels.set(inbound.from, inbound.label.value);
        }

        if ("record" in inbound) {
          yield* deliverRecord(inbound, settled, now);

          return;
        }

        if (inbound.sentBy !== undefined || settled) {
          observeShadow(inbound, now);
          dispatch.send(
            {
              content: renderInbound(tool, inbound),
              customType: "ratking_message",
              details: inboundDetails(inbound, settled),
              display: true,
            },
            { triggerTurn: false }
          );

          return;
        }

        const { notice, surfaces } = announceArrival(inbound);

        if (inbound.verified) {
          turnMail.heard(inbound.from);
        }

        const verdict = attend(
          {
            ...inbound,
            type:
              inbound.kind === "data" ? recordType(inbound.body) : "message",
          },
          inbound.levers ?? {},
          now,
          undefined,
          Option.none()
        );

        observeShadow(inbound, now, verdict);
        yield* recordHit(verdict);

        if (
          Predicate.isTagged(verdict, "Never") &&
          Predicate.isTagged(verdict.reason, "lever") &&
          verdict.reason.rule !== undefined
        ) {
          consume(inbound.id);

          return;
        }

        const timing = holdTiming(
          isHeld(verdict),
          inbound.expiresAt,
          now,
          digestTick,
          laterWindow(verdict)
        );

        if (notice !== undefined && !surfaces) {
          const details = inboundDetails(inbound, settled);

          if (isHeld(verdict)) {
            mail.take(
              {
                ...timing,
                coalesce: true,
                content: notice,
                customType: "ratking_record_notice",
                details,
                id: inbound.id,
              },
              Verdicts.$is("Later")(verdict) ? "digest" : "nextTurn"
            );
          } else {
            dispatch.send(
              {
                content: notice,
                customType: "ratking_record_notice",
                details,
                display: true,
              },
              DISPLAY_ONLY
            );
          }

          return;
        }

        if (surfaces) {
          yield* applyDelivery(verdictToHold(verdict), {
            inject: (hold) =>
              Effect.sync(() => {
                const presentation = (bodyLimit?: number) => {
                  const available = canRead?.() === true;
                  const message = renderInbound(tool, inbound, available);

                  return {
                    content:
                      notice === undefined
                        ? message
                        : `${notice}\n\n${message}`,
                    details: {
                      ...inboundDetails(inbound, settled, available),
                      bodyLimit: inbound.cc ? bodyLimit : undefined,
                    },
                  };
                };

                const pending = {
                  ...timing,
                  ...presentation(),
                  canRead,
                  cc: inbound.cc,
                  coalesce:
                    pi.onBeforeAgentStart !== undefined && hold === "nextTurn",
                  digestMinutes:
                    Predicate.isTagged(verdict, "Later") &&
                    (Predicate.isTagged(verdict.reason, "lever") ||
                      Predicate.isTagged(verdict.reason, "delegated"))
                      ? verdict.window / 60_000
                      : inbound.digestMinutes,
                  id: inbound.id,
                  line: digestLine(inbound),
                  notice,
                  presentation,
                  reason: verdict.reason,
                };

                mail.take(pending, hold);
              }),
            settle: () =>
              Effect.logInfo("Rat King arrival settled without injection").pipe(
                Effect.annotateLogs({
                  from: inbound.from,
                  id: inbound.id,
                  reason: verdict.reason,
                }),
                Effect.andThen(
                  Effect.sync(() => {
                    consume(inbound.id);
                  })
                )
              ),
          });
        } else {
          consume(inbound.id);
        }
      });

    let retired = false;
    let retirement: Retirement | undefined;
    let degraded: string | undefined;

    const run = async <A>(
      effect: Effect.Effect<A, never, Services>,
      fallback: (reason: string) => A,
      signal?: AbortSignal,
      cancelled?: () => A
    ) => {
      if (Option.isNone(runtime)) {
        return fallback(
          retired
            ? "Rat King reader retired; a successor session holds this name"
            : "Rat King has not started; use /ratking connect"
        );
      }

      const exit = await runtime.value.runPromiseExit(
        effect,
        signal === undefined ? undefined : { signal }
      );

      return Exit.match(exit, {
        onFailure: (cause) =>
          Cause.hasInterruptsOnly(cause) && cancelled !== undefined
            ? cancelled()
            : fallback(
                Cause.hasInterruptsOnly(cause) ? "Cancelled" : notRunning(cause)
              ),
        onSuccess: (value) => value,
      });
    };

    const stop = async (awaitRelease = false) => {
      const previous = runtime;

      drain?.stop();
      drain = undefined;
      runtime = Option.none();

      await Effect.runPromise(
        passGate.withPermit(
          Effect.gen(function* stopPassServer() {
            const previousScope = passScope;
            passScope = undefined;
            passLauncher = undefined;

            if (previousScope !== undefined) {
              yield* Scope.close(previousScope, Exit.void);
            }
          })
        )
      );

      if (Option.isSome(previous)) {
        const dispose = Effect.promise(async () => {
          await previous.value.dispose();
        });

        await Effect.runPromise(
          awaitRelease
            ? dispose
            : dispose.pipe(
                Effect.timeoutOption(Duration.millis(RELEASE_WAIT_MS)),
                Effect.asVoid
              )
        );
      }
    };

    const quitDrained = async (
      start: SessionStart,
      reader: DrainedReader,
      restart: (start: SessionStart) => Promise<void>
    ) => {
      const stamp = activity;
      const release = stop(true);

      drainRelease = release;

      try {
        await release;
      } finally {
        drainRelease = undefined;
      }

      if (currentStart !== start) {
        return;
      }

      if (stamp !== activity || !piIdle(start)) {
        await restart(start);

        return;
      }

      start.exitDrained?.(reader);
    };

    const armDrain = (
      start: SessionStart,
      restart: (start: SessionStart) => Promise<void>
    ) => {
      if (exitWindow === undefined) {
        exitWindow = drainWindow(exitSetting, start.warn);
      }

      if (exitWindow === null || start.exitDrained === undefined) {
        return;
      }

      drain = watchDrain(
        exitWindow,
        () =>
          drainReader !== undefined &&
          (drainReader === "send-only" || inboxDrained) &&
          acknowledgments.size === 0 &&
          mail.empty() &&
          wakes.empty() &&
          piIdle(start),
        () => {
          if (drainReader !== undefined) {
            void quitDrained(start, drainReader, restart);
          }
        },
        options.drainClock
      );
    };

    const markRetired = async () => {
      retired = true;
      await stop();
    };

    pi.registerCommand?.(RETIRE_COMMAND, {
      description: RETIRE_COMMAND_DESCRIPTION,
      handler: async (args, print) => {
        const outcome =
          retirement === undefined
            ? await run<RetireOutcome>(retireCommand(args), noNameOutcome)
            : againOutcome(args, retirement);

        if (outcome.retired !== undefined && retirement === undefined) {
          retirement = outcome.retired;
          await markRetired();
        }

        print(outcome.line);
      },
    });

    const forward = async (request: typeof SendRequest.Type) => {
      const outcome = await run(forwardSend(request), (reason) => ({
        code: "NotConfigured" as const,
        reason,
        requestId: request.requestId,
        status: "not-delivered" as const,
      }));

      if (outcome.status === "delivered") {
        turnMail.addressed(outcome.to);
      }

      pi.events.emit(SEND_RESULT_EVENT, outcome);
    };

    pi.events.on(SEND_EVENT, (data) => {
      const request = Schema.decodeUnknownOption(SendRequest)(data);

      if (Option.isSome(request)) {
        shadow?.send();
        void forward(request.value);

        return;
      }

      const loose = Schema.decodeUnknownOption(
        Schema.Struct({ requestId: Schema.String })
      )(data);

      if (Option.isSome(loose)) {
        pi.events.emit(SEND_RESULT_EVENT, {
          code: "NotAttempted" as const,
          reason:
            "InvalidRequest: ratking/send needs requestId and exactly one of body or record ($type string), with optional to, replyTo, encrypt and kind message, ask or data",
          requestId: loose.value.requestId,
          status: "not-delivered" as const,
        });
      }
    });

    const passBlocked = (name: string, runId: string, reason: string) =>
      Effect.gen(function* postPassBlocked() {
        yield* Effect.sync(() => {
          pi.events.emit("ratking/pass:blocked", {
            kind: "blocked",
            reason,
            run: runId,
          });
        });
        const settings = yield* Settings;
        const identity = yield* ensureIdentity(name, undefined, true);

        const now = yield* Clock.currentTimeMillis;

        const content = {
          author: identity.did,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          kind: "blocked" as const,
          text: `Pass run ${runId} blocked\n${reason}`,
          uri: `ratking:pass:${runId}:${now}`,
        };

        const input = yield* Schema.decodeUnknownEffect(PassIngest.Input)({
          desk: identity.did,
          item: { ...content, cid: yield* ownerCid(content) },
        });

        const encoded = yield* Schema.encodeEffect(PassIngest.Input)(input);

        const response = yield* Transport.use((transport) =>
          transport.request({
            input: encoded,
            method: "POST",
            nsid: PassIngest.Method.nsid,
            params: undefined,
          })
        ).pipe(
          Effect.provide(
            transportLayer(
              settings.endpoint,
              `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
              identity
            )
          )
        );

        if (response.status < 200 || response.status >= 300) {
          yield* Effect.logError("Pass blocked desk item was refused");
        }
      }).pipe(
        Effect.matchEffect({
          onFailure: () =>
            Effect.logError("Pass blocked desk item could not be stored"),
          onSuccess: () => Effect.void,
        })
      );

    const launchPass = (input: typeof PassStart.Type) =>
      passGate.withPermit(
        Effect.gen(function* launchPassRun() {
          const status = yield* RatKing.use((ratking) => ratking.status);

          if (
            Option.isNone(status.self) ||
            status.self.value.name !== input.desk
          ) {
            return yield* passFailure(
              "only a named desk session can launch its own passes"
            );
          }

          if (passLauncher === undefined) {
            const identity = yield* ensureIdentity(input.desk, undefined, true);

            if (identity.did !== status.self.value.did) {
              return yield* passFailure(
                "leased desk identity does not match this session"
              );
            }

            const path = yield* Path.Path;
            const home = yield* Config.String("HOME");
            const directory = path.join(home, ".local/state/ratking/pass");
            const scope = yield* Scope.make();
            const context = yield* Effect.context<Services>();

            const launcher = yield* makePassLauncher({
              desk: input.desk,
              deskDid: identity.did,
              key:
                "sign" in identity
                  ? {
                      publicKey: identity.signing,
                      sign: (bytes) =>
                        identity.sign(bytes).pipe(
                          Effect.map(base64url),
                          Effect.mapError((error) => passFailure(error.reason))
                        ),
                    }
                  : yield* importDeskSigningKey(identity.signing),
              onBlocked: (runId, reason) =>
                passBlocked(input.desk, runId, reason).pipe(
                  Effect.provideContext(context),
                  Effect.forkIn(scope),
                  Effect.asVoid
                ),
              registry: yield* makeRunRegistry(directory, input.desk),
              socket: socketPath(directory, input.desk),
            });

            yield* servePassSocket(directory, input.desk, launcher).pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.onError(() => Scope.close(scope, Exit.void))
            );
            passScope = scope;
            passLauncher = launcher;
          }

          return yield* passLauncher.start(input);
        })
      );

    pi.events.on("ratking/pass:start", (data) => {
      const request = Schema.decodeUnknownOption(
        Schema.Struct({ ...PassStart.fields, requestId: Schema.String })
      )(data);

      const loose = Schema.decodeUnknownOption(
        Schema.Struct({ requestId: Schema.String })
      )(data);

      if (Option.isNone(loose)) {
        return;
      }

      const { requestId } = loose.value;

      const refuse = (reason: string) => ({
        code: "NotAttempted" as const,
        reason,
        requestId,
        status: "not-delivered" as const,
      });

      const launch = async () => {
        const result = Option.isNone(request)
          ? refuse("Invalid pass launch request")
          : await run(
              launchPass(request.value).pipe(
                Effect.map((value) => ({
                  ...value,
                  requestId,
                  status: "started" as const,
                })),
                Effect.catch((error) =>
                  Effect.succeed(
                    refuse(
                      Schema.is(Schema.Struct({ reason: Schema.String }))(error)
                        ? error.reason
                        : "Pass launch failed"
                    )
                  )
                )
              ),
              refuse
            );

        pi.events.emit("ratking/pass:start:result", result);
      };

      void launch();
    });

    pi.events.on("ratking/pass:close", (data) => {
      const request = Schema.decodeUnknownOption(
        Schema.Struct({ requestId: Schema.String, run: PassRun })
      )(data);

      if (Option.isNone(request)) {
        return;
      }

      const close = async () => {
        const result = await run(
          passGate
            .withPermit(
              Effect.gen(function* closePassRun() {
                if (passLauncher === undefined) {
                  return {
                    code: "NotAttempted",
                    requestId: request.value.requestId,
                    status: "not-delivered",
                  };
                }

                yield* passLauncher.close(request.value.run);

                return { requestId: request.value.requestId, status: "closed" };
              })
            )
            .pipe(
              Effect.catch(() =>
                Effect.succeed({
                  code: "NotAttempted",
                  requestId: request.value.requestId,
                  status: "not-delivered",
                })
              )
            ),
          (reason) => ({
            code: "NotAttempted",
            reason,
            requestId: request.value.requestId,
            status: "not-delivered",
          })
        );

        pi.events.emit("ratking/pass:close:result", result);
      };

      void close();
    });

    pi.events.on(STATUS_EVENT, (data) => {
      const request = Schema.decodeUnknownOption(
        Schema.Struct({ requestId: Schema.String })
      )(data);

      if (Option.isNone(request)) {
        return;
      }

      const status = async () => {
        const current = await run<ReaderStatus>(
          RatKing.use((ratking) => ratking.status).pipe(
            Effect.map((value) => ({
              did: value.self.pipe(
                Option.map((own) => own.did),
                Option.getOrNull
              ),
              name: value.self.pipe(
                Option.map((own) => own.name),
                Option.getOrNull
              ),
              ...Match.value(value.reader).pipe(
                Match.tag("Live", (reader) => ({
                  leaseGeneration: reader.generation,
                  leaseUntil: reader.expiresAt,
                  reader: "live" as const,
                })),
                Match.tag("Acquiring", () => ({
                  reader: "acquiring" as const,
                })),
                Match.tag("SendOnly", () => ({ reader: "send-only" as const })),
                Match.tag("Starting", "Minting", "Retrying", "Refused", () => ({
                  reader: "off" as const,
                })),
                Match.exhaustive
              ),
            }))
          ),
          () => ({
            did: null,
            name: null,
            reader: retired ? ("retired" as const) : ("off" as const),
          })
        );

        pi.events.emit(STATUS_RESULT_EVENT, {
          requestId: request.value.requestId,
          ...current,
        });
      };

      void status();
    });

    pi.events.on(RETIRE_EVENT, (data) => {
      const request = Schema.decodeUnknownOption(
        Schema.Struct({ requestId: Schema.optionalKey(Schema.String) })
      )(data ?? {});

      const retire = async () => {
        await markRetired();

        pi.events.emit(RETIRE_RESULT_EVENT, {
          ...Option.getOrElse(request, () => ({})),
          status: "retired" as const,
        });
      };

      void retire();
    });

    const startup = (
      start: SessionStart,
      stopped: Promise<void>,
      epoch: number,
      settle: (reporter: Option.Option<TurnReporter>) => void
    ) => {
      const current = () => epoch === starts && Option.isSome(runtime);

      const onInboxDrained = (drained: boolean) => {
        if (current()) {
          inboxDrained = drained;
          drain?.check();
        }
      };

      return Layer.unwrap(
        Effect.gen(function* bootRatKing() {
          const began = yield* Clock.currentTimeMillis;

          if (
            start.digestTickMillis !== undefined &&
            start.digestTickMillis > MAX_DIGEST_TICK_MS
          ) {
            yield* Effect.logInfo("Rat King digest tick clamped").pipe(
              Effect.annotateLogs({
                effectiveMillis: MAX_DIGEST_TICK_MS,
                requestedMillis: start.digestTickMillis,
              })
            );
          }

          yield* Effect.promise(async () => {
            await stopped;
          }).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.withSpan("RatKing.startup.stop")
          );

          const afterStop = yield* Clock.currentTimeMillis;

          const names = start.names ?? [];

          const initial = yield* options
            .facts(
              start.session,
              start.sessionName,
              start.interactive,
              names,
              start.parentSession,
              start.mode
            )
            .pipe(
              Effect.mapError(
                (error) => new NotConfigured({ reason: error.message })
              ),
              Effect.withSpan("RatKing.startup.facts")
            );

          if (initial.t3 === true && initial.nameless === true) {
            return yield* new NotConfigured({ reason: T3_NOT_ENROLLED });
          }

          const collected: NamedFacts =
            start.connectionName === undefined
              ? initial
              : connectedFacts(initial, start.connectionName);

          const afterFacts = yield* Clock.currentTimeMillis;

          const source: NameSourceValue =
            collected.source ??
            (Option.isSome(collected.env) ? "env" : "default");

          let recorded = names.at(-1);

          const publishShellName = (name: string) => {
            if (collected.disabled !== true) {
              options.shell?.publish(start.session, name);
            }
          };

          ownName = Option.getOrUndefined(collected.env);

          if (current() && ownName !== undefined) {
            publishShellName(ownName);
          }

          ownLabel = collected.label ?? (() => collected.pane);

          turns = turnReporter(collected, start.turnCount, start.rememberTurn);
          settle(Option.some(turns));

          const remember = (name: string) => {
            if (collected.disabled === true) {
              return;
            }

            const entry: NameEntryValue = {
              name,
              session: start.session,
              source,
            };

            if (collected.derived === true) {
              Object.assign(entry, { derived: true });
            }

            if (collected.parent !== undefined) {
              Object.assign(entry, { parent: collected.parent });
            }

            if (
              start.rememberName !== undefined &&
              shouldRecord(recorded, entry)
            ) {
              recorded = entry;
              start.rememberName(entry);
            }
          };

          const probeHeld = async (name: string) => {
            if (Option.isNone(runtime)) {
              return;
            }

            const exit = await runtime.value.runPromiseExit(
              Inbox.use((held) => held.holder)
            );

            if (
              Exit.isSuccess(exit) &&
              heldElsewhere(exit.value, start.session) &&
              degraded === undefined
            ) {
              degraded = heldReason(name);
              start.status?.(heldNotice(name));
              start.warn(heldNotice(name));
            }
          };

          let firstState = true;

          const logFirstState = (reader: ReaderState) => {
            if (!firstState || Option.isNone(runtime)) {
              return;
            }

            firstState = false;

            void runtime.value.runPromiseExit(
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  Effect.logInfo("Rat King first reader state").pipe(
                    Effect.annotateLogs({
                      reader: reader._tag,
                      sinceStartMs: now - began,
                    })
                  )
                )
              )
            );
          };

          const facts: SessionFacts = {
            ...collected,
            onOutbox: (report) => {
              if (!current()) {
                return;
              }

              for (const line of outboxNotices(report)) {
                start.warn(line);
              }
            },
            onState: (reader) => {
              if (!current()) {
                return;
              }

              updateDrainReader(reader);
              logFirstState(reader);
              start.onReaderState?.(reader);

              if (
                Predicate.isTagged(reader, "Retrying") &&
                reader.notice !== undefined &&
                !identityNotices.has(reader.reason)
              ) {
                identityNotices.add(reader.reason);
                start.warn(reader.notice);
              }

              const named = stateName(reader);

              if (
                Option.isSome(named) &&
                !(
                  collected.nameless === true &&
                  (Predicate.isTagged(reader, "SendOnly") ||
                    Predicate.isTagged(reader, "Refused"))
                )
              ) {
                ownName = named.value;

                publishShellName(named.value);

                remember(named.value);
              }

              if (Predicate.isTagged(reader, "Live")) {
                degraded = undefined;
              }

              if (
                Predicate.isTagged(reader, "SendOnly") &&
                reader.reason === heldReason(reader.name)
              ) {
                start.status?.(heldNotice(reader.name));

                if (degraded !== heldReason(reader.name)) {
                  start.warn(heldNotice(reader.name));
                }

                degraded = heldReason(reader.name);
              } else if (degraded === undefined) {
                start.status?.(readerFooter(reader));
              }

              if (
                Predicate.isTagged(reader, "Acquiring") &&
                source === "restored"
              ) {
                void probeHeld(reader.name);
              }

              if (Predicate.isTagged(reader, "Live")) {
                void reportTurn((reporter) => reporter.idle());
              }
            },
            shownBy: (id) => Effect.sync(() => shownAs(inSession(), id)),
          };

          if (pi.showWaiting !== undefined && current()) {
            Object.assign(facts, { showWaiting: pi.showWaiting });
          }

          if (current()) {
            start.status?.(IDENTITY_FOOTER);
          }

          return Layer.effectDiscard(
            Effect.gen(function* startReader() {
              const settings = yield* Settings;

              if (
                collected.t3 === true &&
                Option.exists(collected.env, (name) =>
                  isReserved(settings.reserved, name)
                )
              ) {
                return yield* new NotConfigured({
                  reason: "T3 enrollment cannot claim a reserved name",
                });
              }

              const context = yield* Effect.context<Services>();
              clock = yield* Clock.Clock;
              const built = yield* Clock.currentTimeMillis;

              yield* Effect.logInfo("Rat King startup timings").pipe(
                Effect.annotateLogs({
                  factsMs: afterFacts - afterStop,
                  layerMs: built - afterFacts,
                  stopMs: afterStop - began,
                })
              );

              if (start.parentNotice !== undefined) {
                yield* Effect.logWarning(start.parentNotice);
              }

              recordHit = (verdict) =>
                countFilterHit(verdict).pipe(
                  Effect.provideContext(context),
                  Effect.matchEffect({
                    onFailure: (failure) =>
                      Effect.logWarning(
                        "Filter hit count unavailable",
                        failure
                      ),
                    onSuccess: () => Effect.void,
                  })
                );
              shadow = shadowReader({
                append: shadowJournal(settings.state),
                classify:
                  start.classifyJev ?? (() => Effect.fail("unavailable")),
                envEnabled: process.env.RATKING_JEV_SHADOW === "1",
                reader: () => ownName,
              });
              yield* digestTicks;

              return yield* RatKing.use((ratking) =>
                ratking.run(
                  facts,
                  deliver,
                  drain === undefined ? undefined : onInboxDrained,
                  (notice) => {
                    unopened = notice;
                  }
                )
              );
            })
          ).pipe(
            Layer.provideMerge(
              options.layer.pipe(Layer.withSpan("RatKing.startup.layer"))
            )
          );
        })
      );
    };

    const boot = async (
      live: Runtime,
      start: SessionStart,
      epoch: number,
      settle: (reporter: Option.Option<TurnReporter>) => void
    ) => {
      const exit = await live.runPromiseExit(Effect.void);

      settle(Option.none());

      if (
        Exit.isFailure(exit) &&
        epoch === starts &&
        Option.isSome(runtime) &&
        runtime.value === live &&
        !Cause.hasInterruptsOnly(exit.cause)
      ) {
        start.status?.(offFooter(notRunning(exit.cause)));
        start.warn(`Rat King is off: ${notRunning(exit.cause)}`);
      }

      start.onStarted?.();
    };

    // oxlint-disable-next-line eslint/require-await -- Pi awaits session_start; Rat King starts in the background so this returns at once.
    const restartReader = async (start: SessionStart) => {
      options.shell?.reset();

      currentStart = start;
      retired = false;
      retirement = undefined;
      isIdle = start.isIdle ?? idle;
      digestTick =
        start.digestTickMillis === undefined
          ? DIGEST_TICK
          : Duration.millis(
              Math.min(start.digestTickMillis, MAX_DIGEST_TICK_MS)
            );

      const stopped = drainRelease ?? stop();

      starts += 1;
      hadLease = false;
      drainReader = undefined;
      inboxDrained = false;

      const epoch = starts;

      shadow = undefined;
      mail.clear();
      wakes.clear();
      acknowledgments.clear();
      carrying.clear();
      unopened = undefined;
      controlRecords.clear();
      knownLabels.clear();
      turnMail.restore(start.shownTurns ?? [], start.rememberShownTurn);

      degraded = undefined;
      turns = undefined;

      const reporter = Deferred.makeUnsafe<Option.Option<TurnReporter>>();

      const settle = (value: Option.Option<TurnReporter>) => {
        Deferred.doneUnsafe(reporter, Exit.succeed(value));
      };

      turnSource = reporter;
      start.status?.(STARTING_FOOTER);

      const live: Runtime = ManagedRuntime.make(
        startup(start, stopped, epoch, settle)
      );

      runtime = Option.some(live);
      armDrain(start, restartReader);

      void boot(live, start, epoch, settle);
    };

    const connectionGate = Semaphore.makeUnsafe(1);

    const connect = async (
      name?: string
    ): Promise<Partial<ToolText> & { text: string }> =>
      await Effect.runPromise(
        connectionGate.withPermit(
          Effect.promise(async () => {
            const start = currentStart;

            if (start?.interactive !== true) {
              return {
                isError: true,
                text: "Live connect needs an interactive Pi; open a UI session and use /ratking connect",
              };
            }

            const liveName = await run(
              RatKing.use((king) => king.status).pipe(
                Effect.map(({ reader }) =>
                  ReaderState.$is("Live")(reader)
                    ? Option.some(reader.name)
                    : Option.none<string>()
                )
              ),
              () => Option.none<string>()
            );

            if (Option.isSome(liveName)) {
              return { text: `Rat King is already live as ${liveName.value}` };
            }

            const requested = name ?? autoName(start.session);

            const checked = await run(
              Effect.gen(function* checkConnection() {
                const facts = yield* options.facts(
                  start.session,
                  start.sessionName,
                  true,
                  start.names,
                  start.parentSession
                );

                if (facts.disabled === true) {
                  return {
                    isError: true,
                    text: "RATKING_NAME=off disables connect; enable this session and use /ratking connect",
                  };
                }

                yield* claimName(connectedFacts(facts, requested));

                return { text: "" };
              }).pipe(
                Effect.catch((error) =>
                  Effect.succeed({
                    isError: true,
                    text: `${"reason" in error ? error.reason : error.message}; use /ratking connect with a different name`,
                  })
                )
              ),
              (reason): Partial<ToolText> & { text: string } => ({
                isError: true,
                text: `${reason}; use /ratking connect`,
              })
            );

            if (checked.isError === true) {
              return checked;
            }

            if (currentStart !== start) {
              return {
                isError: true,
                text: "The Pi session changed; use /ratking connect in the current session",
              };
            }

            const outcome = Deferred.makeUnsafe<
              Partial<ToolText> & { text: string }
            >();

            const done = (value: Partial<ToolText> & { text: string }) => {
              Deferred.doneUnsafe(outcome, Exit.succeed(value));
            };

            await restartReader({
              ...start,
              connectionName: requested,
              onReaderState: (reader) => {
                if (ReaderState.$is("Live")(reader)) {
                  done({ text: `Rat King is live as ${reader.name}` });
                } else if (
                  ReaderState.$is("Refused")(reader) ||
                  ReaderState.$is("SendOnly")(reader)
                ) {
                  done({
                    isError: true,
                    text: `${reader.reason}; use /ratking connect`,
                  });
                }
              },
              warn: (message) => {
                start.warn(message);
                done({
                  isError: true,
                  text: `${message}; use /ratking connect`,
                });
              },
            });

            return await Effect.runPromise(
              Deferred.await(outcome).pipe(
                Effect.timeoutOption("15 seconds"),
                Effect.map(
                  Option.getOrElse(() => ({
                    text: `Rat King is connecting as ${requested}; check status or use /ratking connect`,
                  }))
                )
              )
            );
          })
        )
      );

    pi.registerCommand?.("ratking", {
      description: "Connect this Pi: /ratking connect [name]",
      handler: async (args, print) => {
        const [action, name, extra] = args.trim().split(/\s+/u);

        if (action !== "connect" || extra !== undefined) {
          print("Use /ratking connect [name]");

          return;
        }

        const result = await connect(name);

        print(result.text);
      },
    });

    pi.registerTool({
      description: description(tool),
      execute: async (_id, params, signal, onUpdate) => {
        if (params.action === "connect") {
          return toolResult({
            details: {},
            isError: false,
            ...(await connect(params.name)),
          });
        }

        const update = (progress: ToolText) => onUpdate?.(toolResult(progress));
        const phase = idleDispatch();

        const result = await executeToolWithLiveness(
          ready() ? initialPhase(params) : STARTING_PHASE,
          (report) =>
            Effect.promise(async () => {
              const outcome = await run(
                Effect.gen(function* execute() {
                  yield* report(initialPhase(params));

                  const decoded =
                    yield* Schema.decodeUnknownEffect(ToolParams)(params);

                  const settings = yield* Settings;
                  const context = yield* Effect.context<Services>();

                  const status = yield* RatKing.use(
                    (ratking) => ratking.status
                  );

                  ownName = Option.getOrUndefined(
                    status.self.pipe(Option.map((self) => self.name))
                  );

                  return yield* withTurnWait(
                    turns,
                    decoded,
                    runAction(
                      tool,
                      settings.askTimeoutMs,
                      decoded,
                      phase,
                      filterHits.pipe(Effect.provideContext(context)),
                      (sendPhase) => report(phaseText(sendPhase))
                    )
                  );
                }).pipe(
                  Effect.orElseSucceed((): ToolText => ({
                    details: { error: true },
                    isError: true,
                    text: "Invalid Rat King tool parameters",
                  }))
                ),
                (reason) => notConfiguredText(new NotConfigured({ reason })),
                signal,
                () => cancelledText(params, Ref.getUnsafe(phase))
              );

              if (
                !outcome.isError &&
                Schema.is(Schema.Struct({ retired: Schema.Literal(true) }))(
                  outcome.details
                )
              ) {
                await markRetired();
              }

              const sentTo = Schema.decodeUnknownOption(
                Schema.Struct({ to: Schema.String })
              )(outcome.details);

              if (!outcome.isError && Option.isSome(sentTo)) {
                turnMail.addressed(sentTo.value.to);
              }

              return outcome;
            }),
          update
        );

        return toolResult(result);
      },
      executionMode: "parallel",
      label: "🐀",
      name: tool,
      parameters,
      promptSnippet: promptSnippet(tool),
      renderCall: (args, theme, context) =>
        callView(tool, args, theme, labels, context),
      renderResult: (result, { expanded, isPartial }, theme, context) =>
        resultView(
          {
            action: context.args.action,
            details: result.details,
            expanded,
            isError: context.isError,
            isPartial,
            text: result.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
          },
          theme,
          labels,
          context
        ),
    });

    pi.onSessionStart(restartReader);
    pi.onSessionEnd(async () => {
      if (turns?.holding() === true) {
        await reportTurn((reporter) => reporter.quit());
      }

      currentStart = undefined;

      await (drainRelease ?? stop());

      options.shell?.reset();
    });
  };

export const asPiExtension =
  (install: ReturnType<typeof ratkingExtension>): ExtensionFactory =>
  async (pi) => {
    await install(piHost(pi));
  };

const production: ExtensionFactory = async (pi) => {
  const shell = shellIdentity(process.env);

  await asPiExtension(
    ratkingExtension({
      drainSetting,
      facts: (...args) =>
        collectFacts(...args).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, shell.config())
        ),
      layer: appLayer,
      shell,
      tool: toolName.pipe(Effect.provide(NodeServices.layer)),
    })
  )(pi);
};

export default production;
