/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- Effect service, Schema errors and the reader state enum share their owning port. */
import { plaintext } from "@rat-king/envelope/canonical";
import * as Wake from "@rat-king/lexicon/agentgraph.wake";
import type * as Prefs from "@rat-king/lexicon/attention.prefs";
import type * as AttentionStatus from "@rat-king/lexicon/attention.status";
import * as Defs from "@rat-king/lexicon/defs";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import * as Confirm from "@rat-king/lexicon/mailbox.confirmListing";
import * as InboxPage from "@rat-king/lexicon/mailbox.listPage";
import * as Waiting from "@rat-king/lexicon/mailbox.listWaiting";
import * as Runtime from "@rat-king/lexicon/runtime";
import type * as Lease from "@rat-king/lexicon/runtime.lease";
import { Transport } from "@rat-king/lexicon/transport";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { signedTurn } from "@rat-king/lexicon/turns";
import {
  confirmListing,
  listPage,
  listWaiting,
  MailboxClientError,
  ownIdentity,
  prepare,
  readerCannotRender,
  recordType,
  SendOutcomes,
  transportLayer,
} from "@rat-king/mailbox-client";
import type {
  Batch,
  ConsumeOptions,
  LeaseFence,
  MessageMeta,
  OpenedMessage,
  PeerDocument,
  SendOutcome,
} from "@rat-king/mailbox-client";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import type { RuntimeIdentity } from "@rat-king/mailbox-client/identity";
import {
  Cause,
  Clock,
  Context,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Predicate,
  Random,
  Ref,
  Result,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import type { Scope } from "effect";
import { HttpClient, HttpClientError } from "effect/http";

import type { RetryEvent } from "../../mailbox-client/src/retry-metrics.ts";
import { ackRetry } from "./ack-retry.ts";
import { answerPolicy, replyAttempt } from "./ask-resolutions.ts";
import type { AnswerPolicy } from "./ask-resolutions.ts";
import { AskJournal, askAge, openAsks } from "./asks.ts";
import type { AskPorts, AsksApi, PendingAskValue } from "./asks.ts";
import { forwardNames, senderName } from "./attend.ts";
import type { Levers } from "./attend.ts";
import { attentionReader } from "./attention.ts";
import type {
  AttentionApi,
  AttentionChange,
  AttentionValue,
} from "./attention.ts";
import {
  AskAimedAtCc,
  askHint,
  ccLint,
  ccRefusal,
  fyiHint,
  quietHint,
} from "./cc-lint.ts";
import { CommandIssuer, ServiceIssuer, Settings } from "./config.ts";
import type { ThreadRoutingValue } from "./config.ts";
import { injects, recipientLevels, unreadLine } from "./delivery.ts";
import type { RecipientLevelValue } from "./delivery.ts";
import { digestFor } from "./digest.ts";
import { projectLocalNames } from "./directory-list.ts";
import { closestName, matchesName } from "./directory-view.ts";
import { Directory, writePrivateJson } from "./directory.ts";
import type { Listed, Resolved } from "./directory.ts";
import { quietAsk, reasonOf } from "./errors.ts";
import type { QuietAsk } from "./errors.ts";
import {
  attachIdentity,
  claimName,
  ensureIdentity,
  IdentityError,
  publicDocument,
  signerSelection,
} from "./identity.ts";
import type { SessionFacts } from "./identity.ts";
import { Issuer, IssuerError } from "./issuer.ts";
import {
  LEASE_TTL_MS,
  readerRetryDelay,
  recoverHeld,
  parkUntilClaimOrRetry,
  successionRetryDelay,
  UNIDENTIFIED,
} from "./lease-recovery.ts";
import { withLock } from "./lock.ts";
import {
  AgentName,
  addressedElsewhere,
  canonicalName,
  didFor,
  isReserved,
  provisionLabel,
  verifiedSender,
} from "./name.ts";
import { failureNotice, failureSummary } from "./outbox-view.ts";
import * as Outbox from "./outbox.ts";
import type { FlushReport, OutboxSummary, WakeIntentValue } from "./outbox.ts";
import {
  COPY_BODY_MAX,
  decodePayload,
  decodeRecord,
  PayloadJson,
  RecordJson,
  replyRef,
  SUMMARY_MAX,
  wakeIntent,
} from "./payload.ts";
import type {
  Inbound,
  InboundRecord,
  KindValue,
  LexiconRecordValue,
  PayloadValue,
} from "./payload.ts";
import type { PrefsEditReentered } from "./prefs-lock.ts";
import { PRESENCE_TTL_MS, PresenceTimeout, presenceLine } from "./presence.ts";
import type { PresenceValue } from "./presence.ts";
import { reapPrivateFiles, replacePrivateFile } from "./private-file.ts";
import { ProcessProbe } from "./process-probe.ts";
import { quarantined, recover } from "./quarantine.ts";
import type { Quarantined } from "./quarantine.ts";
import { Queued, QUEUED_LINE } from "./queued.ts";
import {
  blockedByAncestor,
  errorTag,
  HEARTBEAT_EVERY,
  heldReason,
  HeartbeatJson,
} from "./reader-health.ts";
import type { ReaderHeartbeatValue } from "./reader-health.ts";
import type { ReaderJournal } from "./reader-journal.ts";
import {
  pivotReceipt,
  readerJournal,
  sameReaderIdentity,
} from "./reader-journal.ts";
import { lockReader, readerLeaseJournal } from "./reader-lease.ts";
import { beginList, recoverList } from "./reader-list.ts";
import {
  boundIntake,
  intakeTimeout,
  readerProgress,
  superviseRetries,
  watchReader,
} from "./reader-liveness.ts";
import type { IntakeBudget } from "./reader-liveness.ts";
import { readerStore } from "./reader-store.ts";
import * as Ledger from "./receipt-ledger.ts";
import { RECEIVED_MAIL_TTL_MS, receivedMail } from "./received-mail.ts";
import type { ReceivedMail } from "./received-mail.ts";
import { recentMap } from "./recent.ts";
import { RENDERS } from "./record-visibility.ts";
import {
  copiesOutbound,
  openRelay,
  deliverRelay,
  projectRelay,
  RelayHandled,
  RelayJournal,
  transferCustody,
} from "./relay.ts";
import type { RelayOutboundValue } from "./relay.ts";
import { awaitRestartGate } from "./restart-gate.ts";
import { leftLine } from "./retirement.ts";
import { countRetry, emptyRetries } from "./retry-counters.ts";
import { listRoles, resolveRecipient, RoleRefusal } from "./roles.ts";
import type { RoleEntry, Route } from "./roles.ts";
import {
  guardOutbound,
  OVERRIDE_NEEDS_ENCRYPT,
  secretRefusal,
  SecretFound,
} from "./secret-guard.ts";
import { locateIdentitySecret, SecretStore } from "./secrets.ts";
import { senderText } from "./sender-text.ts";
import {
  CLOSED,
  localId,
  mailKey,
  oneEach,
  realId,
  refParts,
  sharedReason,
  wireId,
} from "./shared-id.ts";
import type { MailRef, ShownBy } from "./shared-id.ts";
import { letterText } from "./stranger-text.ts";
import {
  deskOnRecord,
  enrolAndMint,
  isThreadName,
  standingOf,
  stillMinting,
  T3_RELAY_RENDER,
  undeliverableReason,
} from "./t3-enrollment.ts";
import type { MintOptions, Standing } from "./t3-enrollment.ts";
import { durableThreads } from "./thread-journal.ts";
import {
  openThreadRouting,
  projectThread,
  ThreadJournal,
} from "./thread-routing.ts";
import {
  replyRecipients,
  ThreadJournal as InboundThreadJournal,
  Threads,
  threadsLayer,
} from "./threads.ts";
import type { Received, Reply, Seen } from "./threads.ts";
import { unopenedNotice } from "./unopened-notice.ts";
import type { UnopenedNotice } from "./unopened-notice.ts";
import { setUnopenedAside } from "./unopened.ts";
import { waitingLetters } from "./waiting-letters.ts";

export type { WaitingList } from "./waiting-list.ts";

export const NotDeliveredCode = Schema.Literals([
  "NotConfigured",
  "NoIdentity",
  "UnknownName",
  "Self",
  "NotAttempted",
  "Rejected",
  "Uncertain",
  "Refused",
  "Partial",
  "Retired",
  "RoleUnresolved",
  "ReaderCannotRender",
  "ReplyRecipientMismatch",
  "AskAimedAtCc",
  "SecretInMessage",
  "SecretOverrideUnsealed",
  "T3Undeliverable",
  "T3LookupUnavailable",
  "T3LookupRefused",
  "T3SeatUnreadable",
]);

export class NotDelivered extends Schema.TaggedError<NotDelivered>()(
  "NotDelivered",
  {
    addressed: Schema.optionalKey(AskAimedAtCc),
    code: NotDeliveredCode,
    desk: Schema.optionalKey(Schema.String),
    reason: Schema.String,
    secret: Schema.optionalKey(SecretFound),
  }
) {}

export interface SecretGuarded {
  readonly allowSecret?: boolean | undefined;
  readonly encrypt?: boolean | undefined;
  readonly summary?: string | undefined;
}

export const RECORD_UNSCANNABLE =
  "The record does not convert to JSON, so it cannot be checked for credentials; nothing was sent";

export const recordJson = (record: LexiconRecordValue) =>
  Effect.try({
    catch: () =>
      new NotDelivered({ code: "NotAttempted", reason: RECORD_UNSCANNABLE }),
    try: () => JSON.stringify(record),
  }).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
        text ?? ""
      ).pipe(
        Effect.mapError(
          () =>
            new NotDelivered({
              code: "NotAttempted",
              reason: RECORD_UNSCANNABLE,
            })
        )
      )
    )
  );

export const guardSecret = Effect.fn("RatKing.guardSecret")(
  function* guardSecret(
    action: "ask" | "reply" | "send",
    to: string,
    body: string | LexiconRecordValue,
    options: SecretGuarded | undefined
  ) {
    const text = Option.liftPredicate(body, Schema.is(Schema.String));

    const outcome = guardOutbound({
      allowSecret: options?.allowSecret,
      body: Option.getOrUndefined(text),
      encrypt: options?.encrypt,
      record: Schema.is(Schema.String)(body)
        ? undefined
        : yield* recordJson(body),
      summary: options?.summary,
    });

    return yield* Match.value(outcome).pipe(
      Match.tag("Clean", () => Effect.void),
      Match.tag("OverrideNeedsEncrypt", () =>
        Effect.fail(
          new NotDelivered({
            code: "SecretOverrideUnsealed",
            reason: OVERRIDE_NEEDS_ENCRYPT,
          })
        )
      ),
      Match.tag("Refused", ({ found }) =>
        Effect.fail(
          new NotDelivered({
            code: "SecretInMessage",
            reason: secretRefusal(found),
            secret: found,
          })
        )
      ),
      Match.tag("Overridden", ({ found }) =>
        Effect.logWarning("Rat King secret override used").pipe(
          Effect.annotateLogs({
            action,
            attachment: found.attachment ?? "",
            field: found.field,
            kind: found.kind,
            to,
          })
        )
      ),
      Match.exhaustive
    );
  }
);

export class AskFailed extends Schema.TaggedError<AskFailed>()("AskFailed", {
  code: Schema.Literals([
    "NoReply",
    "NoReader",
    "NoSuchMessage",
    "AmbiguousId",
    "SearchIncomplete",
  ]),
  reason: Schema.String,
}) {}

const SUCCESSION_WINDOW_MS = 900_000;

const ROUTE_MS = "3 seconds";

const WHOSE_ID_MS = "3 seconds";

const PEER_TTL_MS = 60_000;

const makePeerCache = () =>
  recentMap<
    string,
    { readonly document: PeerDocument; readonly until: number }
  >(10_000);

const peerCaches = new WeakMap<
  HttpClient.HttpClient,
  ReturnType<typeof makePeerCache>
>();

const peerCache = (http: HttpClient.HttpClient) => {
  const cache = peerCaches.get(http) ?? makePeerCache();

  peerCaches.set(http, cache);

  return cache;
};

export class LeaseHeld extends Schema.TaggedError<LeaseHeld>()("LeaseHeld", {
  expiresAt: Schema.String,
  harness: Schema.String,
  holder: Schema.String,
  name: Schema.String,
  reason: Schema.String,
}) {}

export interface Attached {
  readonly did: string;
  readonly name: string;
  readonly secret: string;
}

export interface Located extends Attached {
  readonly held: boolean;
}

export interface LeaseHolder {
  readonly expiresAt: string;
  readonly generation: number;
  readonly harness: string;
  readonly live: boolean;
  readonly session: string;
}

export interface FilterArrival {
  readonly received: Inbound | InboundRecord;
  readonly sender: string;
  readonly source: "journal" | "mailbox";
}

export interface PeekOptions {
  readonly refreshAsks?: boolean;
  readonly afterSeq?: number;
  readonly all?: boolean;
}

export interface Peeked {
  readonly encrypted: boolean;
  readonly received: Inbound | InboundRecord;
  readonly redelivered: boolean;
  readonly invalidSignature?: true;
  readonly seq: number;
  readonly state: string;
}

export interface Unreadable {
  readonly id: string;
  readonly reason: string;
  readonly senderDid: string;
  readonly seq: number;
}

export interface Peek {
  readonly hasMore?: boolean;
  readonly messages: readonly Peeked[];
  readonly throughSeq: number;
  readonly unreadable: readonly Unreadable[];
}

export type ReadPageOptions = { readonly id: string } & (
  | { readonly scope: "unread" }
  | {
      readonly scope: "history";
      readonly refreshAsks?: boolean;
      readonly beforeSeq?: number;
    }
);

export interface ReadPage extends Pick<Peek, "messages" | "unreadable"> {
  readonly matchedId?: string;
  readonly nextBeforeSeq?: number;
}

export const isMessageId = Schema.is(
  Runtime.lexString({ format: "tid", type: "string" })
);

export interface AttentionSnapshot {
  readonly enabled: boolean;
  readonly prefs: Prefs.MainValue;
  readonly status: AttentionStatus.MainValue;
}

export interface HoldOptions {
  readonly manual?: {
    readonly acknowledged: () => void;
    readonly remaining: (count: number) => void;
    readonly skipped: (
      reason: "delegated" | "unopenable" | "settled" | "expired"
    ) => void;
  };
  readonly afterSeq?: number;
  readonly session: string;
}

export type HeldDelivery = (
  entry: Peeked,
  ack: Effect.Effect<void, NotDelivered>
) => Effect.Effect<void, NotDelivered>;

export type ReaderState = Data.TaggedEnum<{
  Starting: { readonly reason: string };
  Minting: { readonly name: string };
  Acquiring: { readonly name: string; readonly did: string };
  Live: {
    readonly name: string;
    readonly did: string;
    readonly generation: number;
    readonly expiresAt: string;
  };
  Retrying: {
    readonly name: Option.Option<string>;
    readonly attempt: number;
    readonly reason: string;
    readonly notice?: string;
  };
  Refused: { readonly name: string; readonly reason: string };
  SendOnly: { readonly name: string; readonly reason: string };
}>;

export const ReaderState = Data.taggedEnum<ReaderState>();

export type ClaimOutcome = Data.TaggedEnum<{
  Idle: { readonly gate: "absent" };
  Requested: { readonly gate: "released" };
  Held: { readonly holder: LeaseHolder };
}>;

export const ClaimOutcome = Data.taggedEnum<ClaimOutcome>();

export class ReaderControl extends Context.Service<
  ReaderControl,
  { readonly claim: Effect.Effect<ClaimOutcome> }
>()("ratking/ReaderControl") {}

export const ADMISSION_TRIES = 10;

export const QUEUE_TRIES = 3;

export const OUTBOX_TICK_MS = 5000;

export const OUTBOX_TICK_CAP_MS = 15_000;

export interface OutboxTimingValue {
  readonly holdMs: number;
  readonly tickMs: number;
  readonly tickCapMs: number;
  readonly flushFloorMs: number;
  readonly ttlMs: number;
}

export const OutboxTiming = Context.Reference<OutboxTimingValue>(
  "RatKing.OutboxTiming",
  {
    defaultValue: () => ({
      flushFloorMs: OUTBOX_TICK_MS,
      holdMs: Outbox.IN_FLIGHT_MS,
      tickCapMs: OUTBOX_TICK_CAP_MS,
      tickMs: OUTBOX_TICK_MS,
      ttlMs: Outbox.OUTBOX_TTL_MS,
    }),
  }
);

const QUEUE_SETTLE_MARGIN_MS = 500;

const settleBeforeCaller = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* settleAhead() {
    const at = yield* Deadline.Deadline;
    const left = yield* Deadline.remaining;

    return yield* Number.isFinite(at)
      ? effect.pipe(
          Effect.provideService(
            Deadline.Deadline,
            at - Math.min(QUEUE_SETTLE_MARGIN_MS, Math.floor(left / 10))
          )
        )
      : effect;
  });

interface Parked {
  readonly entry: Outbox.OutboxEntryValue;
  readonly file: string;
  readonly id: string;
  readonly to: string;
}

export const ADMISSION_CEILING_MS = 15_000;

export const admissionCeiling = (count: number) =>
  Math.min(
    1000 * 2 ** Math.min(Math.max(count - 1, 0), 10),
    ADMISSION_CEILING_MS
  );

export const admissionBackoff = (count: number) =>
  Random.nextBetween(0.5, 1).pipe(
    Effect.map((share) =>
      Duration.millis(Math.round(admissionCeiling(count) * share))
    )
  );

export const AdmissionBackoff = Context.Reference<
  (count: number) => Effect.Effect<Duration.Duration>
>("RatKing.AdmissionBackoff", {
  defaultValue: () => admissionBackoff,
});

export interface Self {
  readonly name: string;
  readonly did: string;
  readonly identity: RuntimeIdentity;
  readonly label?: () => Option.Option<string>;
}

interface Admitted {
  readonly delegated?: Defs.DelegationReceiptValue;
  readonly id: string;
  readonly seq: number;
  readonly to: string;
  readonly did: string;
  readonly resolvedTo?: string;
  readonly unread?: string;
}

type Target = Omit<Resolved, "document"> & {
  readonly document?: PeerDocument;
  readonly resolvedTo?: string;
};

const targetRow = (target: Target) => target.resolvedTo ?? target.name;

const selfTarget = (target: Target, own: Self, allowSelfWake: boolean) =>
  target.did === own.did && !(allowSelfWake && target.name === own.name);

const routed = <I extends object>(intent: I, target: Target) =>
  target.resolvedTo === undefined
    ? intent
    : { ...intent, resolvedFrom: target.name };

const admissionOf = (
  target: Pick<Target, "did" | "name" | "resolvedTo">,
  id: string,
  receipt: Defs.ReceiptValue
): Admitted => {
  const admitted: Admitted = {
    did: target.did,
    id,
    seq: receipt.seq,
    to: target.name,
  };

  if (target.resolvedTo !== undefined) {
    Object.assign(admitted, { resolvedTo: target.resolvedTo });
  }

  if (receipt.delegated !== undefined) {
    Object.assign(admitted, { delegated: receipt.delegated });
  }

  return admitted;
};

export interface HandledAck {
  readonly acked: true;
  readonly id: string;
}

interface RecipientWarnings {
  readonly directoryUnchecked?: true;
  readonly droppedCc?: readonly string[];
  readonly queuedCc?: readonly string[];
}

export const recipientWarningLines = ({
  directoryUnchecked,
  droppedCc = [],
  queuedCc = [],
}: RecipientWarnings) => [
  ...(droppedCc.length > 0 ? [`CC skipped: ${droppedCc.join(", ")}`] : []),
  ...(queuedCc.length > 0
    ? [
        `CC queued: ${queuedCc.join(", ")} will deliver when the mailbox is back; do not resend`,
      ]
    : []),
  ...(directoryUnchecked === true
    ? [
        "Recipient directory check unavailable; continued with existing routing and keys where possible",
      ]
    : []),
];

export interface Delivered extends Admitted, RecipientWarnings {
  readonly hint?: string;
  readonly presence?: string;
  readonly recipients?: readonly RecipientLevelValue[];
  readonly sealed?: boolean;
}

interface FrontLoops {
  readonly closed: (mail: MailRef) => Effect.Effect<boolean>;
  readonly transferred: (mail: MailRef) => Effect.Effect<boolean>;
  readonly answered: (
    names: readonly string[]
  ) => Effect.Effect<void, NotDelivered>;
  readonly handled: (mail: {
    readonly did: string;
    readonly id: string;
  }) => Effect.Effect<void, NotDelivered>;
}

interface Sent extends RecipientWarnings {
  readonly from: string;
  readonly to: string;
  readonly cc: readonly string[];
  readonly body: string;
  readonly encrypted: boolean;
  readonly kind: KindValue;
  readonly thread: string;
  readonly replyTo: string | null;
  readonly summary: string | null;
}

const replyKind = (kind: KindValue | undefined) =>
  kind === "data" || kind === "ask" ? kind : "reply";

const replyDelivery = (
  policy: AnswerPolicy | undefined,
  options: SendOptions,
  did: string
) => {
  if (options.quiet !== true) {
    return { quiet: false };
  }

  if (policy === "open" && did === options.replyTo?.senderDid) {
    return { hint: "Sent normally: it answers their open ask.", quiet: false };
  }

  if (policy === "answered" && did === options.replyTo?.senderDid) {
    return {
      hint: "Their ask already had an answer, so this won't wake them. Send it without quiet if they need it now.",
      quiet: true,
    };
  }

  if (policy === "unknown" || policy === "open" || policy === "answered") {
    return {
      hint: "Sent quietly. If this answers their ask, it won't wake them; send again without quiet if they need it now.",
      quiet: true,
    };
  }

  return { quiet: true };
};

const plainHint = (sent: Pick<Sent, "body" | "summary" | "to">) => {
  const text = { body: sent.body, summary: sent.summary ?? undefined };

  return fyiHint({ ...text, to: sent.to }) ?? askHint(text);
};

const quietHintFor = (sent: Sent, quiet: boolean | undefined, ask = false) =>
  quiet === true && !ask && sent.kind !== "data"
    ? quietHint({
        body: sent.body,
        summary: sent.summary ?? undefined,
        to: sent.to,
      })
    : undefined;

const withHint = (delivered: Delivered, hint: string | undefined): Delivered =>
  delivered.hint !== undefined || hint === undefined
    ? delivered
    : { ...delivered, hint };

const observed = (name: string, hook: Effect.Effect<void> | undefined) =>
  hook === undefined
    ? Effect.void
    : hook.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Rat King ${name} hook failed`, cause)
        ),
        Effect.uninterruptible
      );

const reportPhase = (
  options: Pick<SendOptions, "onPhase"> | undefined,
  phase: SendPhase
) => observed("phase", options?.onPhase?.(phase));

const oneLineSummary = (text: string) =>
  text.replaceAll(/\s+/gu, " ").trim().slice(0, SUMMARY_MAX);

const NAMELESS_REASON =
  "This Pi has no Rat King name. Nameless Pis don't register, to stop dead mailboxes, and workers never hold their desk's key. Use /ratking connect in an interactive Pi, or set RATKING_PRINT_NAME or RATKING_NAME";

/* oxlint-disable typescript/no-generated-empty-object-type -- Effect TaggedEnum requires an intentionally empty payload for tag-only variants. */
export type SendPhase = Data.TaggedEnum<{
  Identity: Readonly<Record<never, never>>;
  Reader: Readonly<Record<never, never>>;
  Resolving: { readonly name: string };
  Sealing: Readonly<Record<never, never>>;
  Sending: Readonly<Record<never, never>>;
  Retrying: { readonly attempt: number; readonly reason: string };
  AwaitingReply: { readonly from: string };
}>;

/* oxlint-enable typescript/no-generated-empty-object-type */

export const SendPhase = Data.taggedEnum<SendPhase>();

const sealingPhase = (encrypt: boolean) =>
  encrypt ? SendPhase.Sealing() : SendPhase.Sending();

export interface SendOptions {
  readonly allowSecret?: boolean;
  readonly ccOnPurpose?: boolean;
  readonly copyTo?: string;
  readonly critical?: boolean;
  readonly encrypt?: boolean;
  readonly kind?: KindValue;
  readonly onDispatch?: Effect.Effect<void>;
  readonly onPhase?: (phase: SendPhase) => Effect.Effect<void>;
  readonly queue?: boolean;
  readonly quiet?: true;
  readonly replyTo?: { readonly messageId: string; readonly senderDid: string };
  readonly summary?: string;
  readonly cc?: readonly string[];
  readonly thread?: string;
}

export const markVia = (
  via: string,
  body: string | LexiconRecordValue,
  options?: SendOptions
): Result.Result<
  { readonly body: string; readonly options: SendOptions },
  NotDelivered
> => {
  const text = Option.liftPredicate(body, Schema.is(Schema.String));

  if (Option.isNone(text)) {
    return Result.fail(
      new NotDelivered({
        code: "NoIdentity",
        reason:
          "This Pi has no Rat King name, so it cannot send a record. A typed record has no place for a via marker, so signed by the desk it would assert data as the desk. Give this Pi a name with RATKING_PRINT_NAME or RATKING_NAME",
      })
    );
  }

  const original = options?.summary ?? "";

  return Result.succeed({
    body: `↳ via headless Pi ${via}\n\n${text.value}`,
    options: {
      ...options,
      summary: oneLineSummary(
        `via ${via.replace(/ \([^)]*\)$/u, "")}${original === "" ? "" : ` · ${original}`}`
      ),
    },
  });
};

export type AskOptions = Pick<
  SendOptions,
  | "allowSecret"
  | "ccOnPurpose"
  | "critical"
  | "encrypt"
  | "cc"
  | "onDispatch"
  | "onPhase"
  | "queue"
  | "quiet"
  | "summary"
  | "thread"
> & {
  readonly dueBy?: number;
  readonly onDelivered?: Effect.Effect<void>;
  readonly wait?: boolean;
};

export interface Asked {
  readonly delivered: Delivered;
  readonly reply?: Reply;
}

interface RelayRoute {
  readonly message: (
    inbound: Inbound,
    settled: boolean,
    encrypted: boolean,
    redelivered: boolean
  ) => Effect.Effect<void, NotDelivered>;
  readonly record: (
    inbound: InboundRecord,
    local?: Deliver
  ) => Effect.Effect<void, NotDelivered>;
}

export type Deliver = (
  inbound: Inbound | InboundRecord,
  settled: boolean,
  ack?: Effect.Effect<void>,
  canRead?: () => boolean
) => Effect.Effect<void>;

export interface Status {
  readonly openAsks?: number;
  readonly outbox?: OutboxSummary | undefined;
  readonly outboxUnreadable?: string | undefined;
  readonly reader: ReaderState;
  readonly self: Option.Option<{ readonly name: string; readonly did: string }>;
  readonly endpoint: string;
  readonly quarantine: Quarantined;
}

export class RatKing extends Context.Service<
  RatKing,
  {
    readonly attention: AttentionApi["change"];
    readonly editPreferences: AttentionApi["editPrefs"];
    readonly run: (
      facts: SessionFacts,
      deliver: Deliver,
      onInboxDrained?: (drained: boolean) => void,
      onUnopened?: (notice: UnopenedNotice) => void
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly send: (
      to: string,
      body: string | LexiconRecordValue,
      options?: SendOptions
    ) => Effect.Effect<Delivered, NotDelivered | QuietAsk | Queued>;
    readonly ask: (
      to: string,
      body: string,
      timeout?: Duration.Input,
      options?: AskOptions
    ) => Effect.Effect<Asked, NotDelivered | AskFailed | QuietAsk | Queued>;
    readonly flush: Effect.Effect<FlushReport, NotDelivered>;
    readonly reply: (
      id: string,
      body: string | LexiconRecordValue,
      options?: Pick<
        SendOptions,
        | "allowSecret"
        | "cc"
        | "ccOnPurpose"
        | "encrypt"
        | "kind"
        | "onDispatch"
        | "onPhase"
        | "queue"
        | "quiet"
        | "summary"
      > & {
        readonly replyAll?: boolean;
        readonly senderDid?: string | undefined;
        readonly to?: string | undefined;
      }
    ) => Effect.Effect<Delivered, NotDelivered | AskFailed | QuietAsk | Queued>;
    readonly handled: (
      id: string
    ) => Effect.Effect<Delivered | HandledAck, NotDelivered | AskFailed>;
    readonly pending: Effect.Effect<readonly Received[]>;
    readonly list: Effect.Effect<readonly Listed[]>;
    readonly directory: (
      params: ListNames.ParamsValue
    ) => Effect.Effect<ListNames.OutputValue, IssuerError>;
    readonly lookup: (name: string) => Effect.Effect<
      {
        readonly name: string;
        readonly aliases: readonly string[];
      },
      NotDelivered
    >;
    readonly roles: Effect.Effect<readonly RoleEntry[], NotDelivered>;
    readonly retire: (
      successor: Option.Option<string>
    ) => Effect.Effect<
      Retire.OutputValue & { readonly left: string },
      NotDelivered
    >;
    readonly status: Effect.Effect<Status>;
  }
>()("pi-ratking/RatKing") {}

interface FollowOptions {
  readonly acquireLog?: ConsumeOptions["acquireLog"];
  readonly afterSeq?: number;
  readonly reader?: "t3-relay";
  readonly session: string;
  readonly ready: Effect.Effect<void>;
  readonly retrying: Effect.Effect<void>;
  readonly shownBy?: ShownBy;
}

export const T3_PROBE_MARKER = "ratking:t3-relay-probe:v1:";

export interface T3ProbeReader {
  readonly lease: Effect.Effect<
    Pick<LeaseHolder, "generation" | "expiresAt">,
    NotDelivered
  >;
  readonly specimen: Effect.Effect<
    Pick<Inbound, "from" | "verified">,
    NotDelivered
  >;
}

export class Inbox extends Context.Service<
  Inbox,
  {
    readonly admitted: (
      id: string
    ) => Effect.Effect<readonly InboxPage.MessageValue[], NotDelivered>;
    readonly attach: (name: string) => Effect.Effect<Attached, NotDelivered>;
    readonly follow: (
      deliver: HeldDelivery,
      options: FollowOptions
    ) => Effect.Effect<void, NotDelivered>;
    readonly hold: (
      deliver: HeldDelivery,
      options: HoldOptions
    ) => Effect.Effect<void, NotDelivered | LeaseHeld>;
    readonly holder: Effect.Effect<Option.Option<LeaseHolder>, NotDelivered>;
    readonly t3ProbeReader: (
      session: string,
      ready: (reader: T3ProbeReader) => Effect.Effect<void>
    ) => Effect.Effect<void, NotDelivered>;
    readonly change: (
      change: AttentionChange
    ) => Effect.Effect<AttentionValue, NotDelivered>;
    readonly editPrefs: <E>(
      edit: (current: Prefs.MainValue) => Effect.Effect<Prefs.MainValue, E>
    ) => Effect.Effect<
      AttentionValue,
      E | NotDelivered | Schema.SchemaError | PrefsEditReentered
    >;
    readonly levers: Effect.Effect<AttentionSnapshot, NotDelivered>;
    readonly filterLevers: Effect.Effect<
      { readonly enabled: boolean; readonly prefs: Prefs.MainValue },
      NotDelivered
    >;
    readonly locate: (name: string) => Effect.Effect<Located, NotDelivered>;
    readonly peek: (options?: PeekOptions) => Effect.Effect<Peek, NotDelivered>;
    readonly peerDocument: (
      did: string
    ) => Effect.Effect<PeerDocument, NotDelivered>;
    readonly readPage: (
      options: ReadPageOptions
    ) => Effect.Effect<ReadPage, NotDelivered>;
    readonly readReceived: (
      id: string
    ) => Effect.Effect<Option.Option<ReceivedMail>, NotDelivered>;
    readonly filterArrival: (
      id: string
    ) => Effect.Effect<Option.Option<FilterArrival>, NotDelivered>;
    readonly sentBySelf: (id: string) => Effect.Effect<boolean, NotDelivered>;
    readonly statusOf: (
      name: string
    ) => Effect.Effect<AttentionStatus.MainValue, NotDelivered>;
  }
>()("ratking-client/Inbox") {}

const Cursor = Schema.Struct({ afterSeq: Schema.Int });

const SavedLease = Schema.Struct({
  did: Schema.String,
  generation: Schema.Int,
  leaseId: Schema.String,
  session: Schema.optionalKey(Schema.String),
});

const peersOf = (documents: readonly PeerDocument[]) => [
  ...new Map(documents.map((document) => [document.id, document])).values(),
];

const instant = (millis: number) => DateTime.makeUnsafe(millis);

const unsettled = (event: Defs.MessageEventValue) =>
  event.receipt.state !== "acked" &&
  event.receipt.state !== "expired" &&
  event.receipt.state !== "failed";

const receiptKey = ({ message }: Defs.ReceiptValue) =>
  `${message.senderDid}/${message.messageId}`;

const currentMail = (
  events: readonly unknown[]
): readonly Defs.MessageEventValue[] => {
  const folded = new Map<string, Defs.MessageEventValue>();

  for (const event of events) {
    if (Schema.is(Defs.MessageEvent)(event)) {
      folded.set(receiptKey(event.receipt), event);

      continue;
    }

    if (!Schema.is(Defs.ReceiptEvent)(event)) {
      continue;
    }

    const key = receiptKey(event.receipt);

    const prior = folded.get(key);

    if (prior !== undefined) {
      folded.set(key, {
        ...prior,
        receipt: { ...prior.receipt, state: event.receipt.state },
      });
    }
  }

  return [...folded.values()];
};

const clipsCopy = (inbound: Inbound | InboundRecord) =>
  !("record" in inbound) &&
  inbound.cc &&
  inbound.encrypted === false &&
  inbound.sentBy === undefined &&
  inbound.noReply !== true &&
  inbound.body.length > COPY_BODY_MAX;

const legacyCc = (
  to: string | undefined,
  cc: readonly string[] | undefined,
  ownName: string,
  reserved: Parameters<typeof addressedElsewhere>[0]
) =>
  to === undefined
    ? cc?.some((name) => !addressedElsewhere(reserved, name, ownName)) === true
    : addressedElsewhere(reserved, to, ownName);

const isCarbonCopy = (
  message: OpenedMessage,
  address: {
    readonly to: string | undefined;
    readonly cc: readonly string[] | undefined;
  },
  ownName: string,
  reserved: Parameters<typeof addressedElsewhere>[0]
) =>
  message.cc !== undefined ||
  (message.delegatedFor === undefined &&
    legacyCc(address.to, address.cc, ownName, reserved));

const custodyOf = (message: OpenedMessage) => {
  const custody: Pick<
    Inbound,
    "delegatedFor" | "delegatedTo" | "expiresAt" | "originalId" | "via"
  > = {};

  if (message.via !== undefined) {
    Object.assign(custody, { via: message.via });
  }

  if (message.expiresAt !== undefined) {
    Object.assign(custody, { expiresAt: message.expiresAt });
  }

  if (message.delegatedTo !== undefined) {
    Object.assign(custody, { delegatedTo: message.delegatedTo });
  }

  if (message.delegatedFor !== undefined) {
    Object.assign(custody, {
      delegatedFor: message.delegatedFor,
      originalId: message.originalId,
    });
  }

  return custody;
};

const persistenceError = (error: { readonly _tag: string }) =>
  new NotDelivered({
    code: "NotAttempted",
    reason: `Relay journal: ${reasonOf(error)}`,
  });

const inheritedThreadEncryption = (
  record: Received,
  options: SendOptions | undefined
) => {
  const source = record.threadRouter ?? record.relay;

  return source !== undefined && options?.encrypt === undefined
    ? { encrypt: source.encrypted }
    : {};
};

const threadIdentity = (
  thread: { readonly thread: string; readonly cwd: string },
  claimed: string,
  options: MintOptions
) =>
  enrolAndMint(thread.thread, thread.cwd, options).pipe(
    Effect.mapError((failure) => new IdentityError({ reason: failure.reason })),
    Effect.filterOrFail(
      (minted) => minted.record.name === claimed,
      (minted) =>
        new IdentityError({
          reason: `T3 thread ${thread.thread} enrolled as ${minted.record.name}, not ${claimed}`,
        })
    ),
    Effect.map((minted) => minted.identity)
  );

const passing = (failure: MailboxClientError) =>
  failure.status === undefined ||
  failure.status >= 500 ||
  failure.status === 429;

const notRegistered = (failure: MailboxClientError) =>
  failure.status === 404 && failure.error === "NotRegistered";

const absent = (failure: { readonly _tag: string }) =>
  Schema.is(MailboxClientError)(failure) && failure.status === 404;

export const transient = (failure: { readonly _tag: string }) =>
  HttpClientError.isHttpClientError(failure) ||
  Predicate.isTagged(failure, "TimeoutError") ||
  (Schema.is(MailboxClientError)(failure) &&
    failure.error !== "InvalidPeerDocument" &&
    (failure.error === "MailboxUnavailable" ||
      failure.status === 429 ||
      failure.status === undefined ||
      failure.status >= 500));

const lookupCause = (failure: { readonly _tag: string }) =>
  Schema.is(MailboxClientError)(failure) && failure.status !== undefined
    ? `${reasonOf(failure)} (HTTP ${failure.status})`
    : reasonOf(failure);

const queuedFailure = (parked: Parked, outbox: number) =>
  new Queued({
    code: "Queued",
    deliverBy: DateTime.formatIso(DateTime.makeUnsafe(parked.entry.deliverBy)),
    id: parked.id,
    outbox: Math.max(outbox, 1),
    reason: `${QUEUED_LINE}. The mailbox did not confirm admission (${parked.entry.reason === "in flight" ? "caller deadline" : parked.entry.reason}); the message waits in this name's outbox and replays with the same id, so it lands once. Do not resend`,
    sealed: !plaintext(parked.entry.envelope),
    to: parked.to,
  });

const sendersIn = ({ messages, unreadable }: ReadPage) =>
  new Set([
    ...messages.map(({ received }) => received.did),
    ...unreadable.map(({ senderDid }) => senderDid),
  ]);

const asRecord = (record: Received) => ({
  id: record.id,
  stored: Option.some(record),
});

export const makeRatKing = Effect.gen(function* makeRatKing() {
  const settings = yield* Settings;
  const lifetime = yield* Effect.scope;
  const directory = yield* Directory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const peerDocuments = peerCache(http);
  const store = yield* SecretStore;
  const issuer = yield* Issuer;

  const refused = (code: typeof NotDeliveredCode.Type) => (reason: string) =>
    new NotDelivered({ code, reason });

  const threadMemory = yield* Threads;

  const threadFile = (name: string) =>
    path.join(settings.state, "threads", `${provisionLabel(name)}.json`);

  const threads = yield* durableThreads(threadMemory, {
    forwards: (name) => settings.relays.some((relay) => relay.to === name),
    load: (name) =>
      fs.exists(threadFile(name)).pipe(
        Effect.flatMap((exists) =>
          exists
            ? fs
                .readFileString(threadFile(name))
                .pipe(
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(
                      Schema.fromJsonString(InboundThreadJournal)
                    )
                  ),
                  Effect.map(Option.some)
                )
            : Effect.succeed(Option.none<typeof InboundThreadJournal.Type>())
        ),
        Effect.mapError((error) =>
          refused("NotAttempted")(`Thread journal: ${reasonOf(error)}`)
        )
      ),
    save: (name, entries) =>
      writePrivateJson(threadFile(name), JSON.stringify(entries)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((error) =>
          refused("NotAttempted")(`Thread journal: ${reasonOf(error)}`)
        )
      ),
  });

  const replyFor = Effect.fn("RatKing.replyRef")(function* replyFor(
    parent: SendOptions["replyTo"]
  ) {
    if (parent === undefined) {
      return Option.none();
    }

    const stored = yield* threads.lookup(parent.messageId, parent.senderDid);

    return Option.some(
      Option.match(stored, {
        onNone: () => replyRef(parent.messageId),
        onSome: (record) =>
          replyRef(parent.messageId, record.reply?.root ?? record.thread),
      })
    );
  });

  const asks = yield* Deferred.make<AsksApi<NotDelivered>>();

  const state = yield* Ref.make<ReaderState>(
    ReaderState.Starting({ reason: "Rat King is starting" })
  );

  const health = yield* Ref.make({
    lastConsumeOk: Option.none<number>(),
    lastError: Option.none<string>(),
    lastReason: Option.none<string>(),
    leaseHeldSince: Option.none<number>(),
  });

  const session = yield* Ref.make(Option.none<SessionFacts>());
  const claimGate = yield* Ref.make(Option.none<Deferred.Deferred<boolean>>());

  const leaseHealth = yield* Ref.make({
    acquisitionSince: 0,
    generation: 0,
    leaseUntil: Option.none<string>(),
  });

  const heartbeat = yield* Ref.make(
    Option.none<{ readonly name: string; readonly startedAt: number }>()
  );

  const retries = yield* Ref.make(emptyRetries());

  const retryMetric = (name: string) => (event: RetryEvent) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Ref.update(retries, (current) => countRetry(current, name, event, now))
      )
    );

  const beatLock = yield* Semaphore.make(1);
  const activity = yield* readerProgress;
  let closing = false;

  const attempts = yield* Ref.make(0);
  const self = yield* Deferred.make<Self, NotDelivered>();
  const established = yield* Ref.make(Option.none<Self>());
  const nameBar = yield* Ref.make(Option.none<string>());
  const fence = yield* Ref.make(Option.none<LeaseFence>());
  const adopting = yield* Ref.make(false);
  const attached = yield* Ref.make(false);
  const lastLease = yield* Ref.make(Option.none<LeaseFence>());

  const pendingIds = Effect.gen(function* pendingIds() {
    const outbound = (yield* Deferred.isDone(asks))
      ? yield* (yield* Deferred.await(asks)).pending
      : [];

    return {
      inbound: (yield* threads.pending).map((entry) => entry.id).toSorted(),
      outbound: outbound.map((entry) => entry.id).toSorted(),
    };
  });

  const displayed = yield* readerJournal({
    pending: pendingIds,
    save: (journal) =>
      readerStore(settings.state, journal.name)
        .save(journal)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError((failure) =>
            refused("NotAttempted")(`Reader journal: ${reasonOf(failure)}`)
          )
        ),
  });

  let pivotParent = Option.none<typeof ReaderJournal.Type>();
  let pivotWritten = false;

  const readReader = (name: string) =>
    readerStore(settings.state, name).load.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((failure) =>
        refused("NotAttempted")(`Reader journal: ${reasonOf(failure)}`)
      )
    );

  const recordPivot = Effect.gen(function* recordPivot() {
    if (pivotWritten || Option.isNone(pivotParent)) {
      return;
    }

    const child = yield* displayed.snapshot;

    if (Option.isSome(child)) {
      const receipt = pivotReceipt(pivotParent.value, child.value);
      yield* writePrivateJson(
        path.join(
          settings.state,
          "pivots",
          `${provisionLabel(receipt.name)}-${receipt.generation}.json`
        ),
        JSON.stringify(receipt)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((error) =>
          refused("NotAttempted")(`Pivot receipt: ${reasonOf(error)}`)
        )
      );
      pivotWritten = true;
    }
  });

  const heldSince = yield* Ref.make(Option.none<number>());

  const front = yield* Ref.make(Option.none<FrontLoops>());
  const seen = recentMap<string, true>(4096);
  const acknowledgments = new Map<string, MessageMeta["ackOutcome"]>();
  const ackRetries = ackRetry(lifetime);
  let observeDrain: ((drained: boolean) => void) | undefined;
  let caughtUp = false;

  const reportDrain = () =>
    observeDrain?.(caughtUp && acknowledgments.size === 0);

  const catchingUp = () => {
    caughtUp = false;
    reportDrain();
  };

  const localMail = (name: string) =>
    receivedMail(settings.state, name).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    );

  const saveFailures = recentMap<string, string>(64);

  const intakeMeta = recentMap<
    string,
    Pick<MessageMeta, "seq" | "redelivered">
  >(4096);

  let retainedMail = new Map<string, number>();
  const journalWriter = yield* Semaphore.make(1);
  let savingMail = false;

  const warnSave = (id: string, tag: string) => {
    const reason = `Could not save the received message to the local journal (${tag})`;
    saveFailures.set(id, reason);

    return Effect.logWarning(reason).pipe(Effect.annotateLogs({ id }));
  };

  const stageDelivery = (
    name: string,
    inbound: Inbound | InboundRecord,
    sourceId: string
  ) =>
    Effect.gen(function* stagePlaintext() {
      if (!clipsCopy(inbound)) {
        return Option.none<() => boolean>();
      }

      const clock = yield* Clock.Clock;
      const journal = yield* localMail(name);
      savingMail = true;

      const saved = yield* journal
        .stage({
          ...intakeMeta.get(sourceId),
          encrypted: false,
          received: inbound,
        })
        .pipe(Effect.result);

      if (Result.isFailure(saved)) {
        yield* warnSave(inbound.id, saved.failure._tag);

        return Option.none<() => boolean>();
      }

      retainedMail = new Map(
        saved.success.map(({ entry, savedAt }) => [entry.received.id, savedAt])
      );

      return Option.some(() => {
        const at = retainedMail.get(inbound.id);

        return (
          !savingMail &&
          at !== undefined &&
          clock.currentTimeMillisUnsafe() - at < RECEIVED_MAIL_TTL_MS
        );
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          savingMail = false;
        })
      ),
      journalWriter.withPermits(1)
    );

  const cacheDelivery = (name: string, entry: ReceivedMail) =>
    localMail(name).pipe(
      Effect.flatMap((mail) => mail.save(entry)),
      Effect.matchEffect({
        onFailure: (error) => warnSave(entry.received.id, error._tag),
        onSuccess: () => Effect.void,
      })
    );

  const displayAck = (
    id: string,
    onOutcome?: (
      outcome: NonNullable<ReceivedMail["ackOutcome"]>
    ) => Effect.Effect<void>
  ): Effect.Effect<void> | undefined => {
    const ack = acknowledgments.get(id);

    if (ack === undefined) {
      return undefined;
    }

    const forget = Effect.sync(() => {
      if (acknowledgments.get(id) === ack) {
        acknowledgments.delete(id);
        reportDrain();
      }
    });

    const leave = Effect.logWarning(
      "Rat King acknowledgment left to the next lease"
    ).pipe(Effect.andThen(forget));

    const attempt = ack.pipe(
      Effect.tap((outcome) => onOutcome?.(outcome) ?? Effect.void),
      Effect.andThen(forget)
    );

    const again = attempt.pipe(
      Effect.as(true),
      Effect.catchTag("MailboxClientError", (failure) =>
        passing(failure) ? Effect.succeed(false) : leave.pipe(Effect.as(true))
      )
    );

    return attempt.pipe(
      Effect.catchTag("MailboxClientError", (failure) =>
        Effect.gen(function* keepTrying() {
          yield* Effect.logWarning(
            "Rat King display acknowledgment failed",
            failure
          );

          if (!passing(failure) || !(yield* ackRetries.add(id, again))) {
            yield* leave;
          }
        })
      )
    );
  };

  const acknowledgeShown = (
    name: string,
    inbound: Inbound | InboundRecord,
    id = inbound.id
  ) =>
    displayAck(
      id,
      clipsCopy(inbound)
        ? (outcome) =>
            localMail(name).pipe(
              Effect.flatMap((mail) => mail.markOutcome(inbound, outcome)),
              Effect.matchEffect({
                onFailure: (error) => warnSave(inbound.id, error._tag),
                onSuccess: () => Effect.void,
              })
            )
        : undefined
    );

  const relayed = new Map<string, string>();

  const consumeAck = (id: string) =>
    (displayAck(id) ?? Effect.void).pipe(Effect.forkIn(lifetime));

  const presences = recentMap<
    string,
    { readonly at: number; readonly value: Option.Option<PresenceValue> }
  >(1024);

  const services = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Settings, settings),
      Effect.provideService(Directory, directory),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(SecretStore, store),
      Effect.provideService(Issuer, issuer)
    );

  const cursorFile = (name: string) =>
    path.join(settings.state, "cursors", `${provisionLabel(name)}.json`);

  const leaseFile = (name: string) =>
    path.join(settings.state, "leases", `${provisionLabel(name)}.json`);

  const readLease = (name: string, did: string, sessionId: string) =>
    fs
      .readFileString(leaseFile(name))
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(SavedLease))
        ),
        Effect.option,
        Effect.map(
          Option.filter(
            (saved) => saved.did === did && saved.session === sessionId
          )
        )
      );

  const writeLegacyLease = (name: string, saved: typeof SavedLease.Type) =>
    Schema.encodeEffect(Schema.fromJsonString(SavedLease))(saved).pipe(
      Effect.flatMap((json) => writePrivateJson(leaseFile(name), json)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        () =>
          new MailboxClientError({
            error: "MailboxUnavailable",
            reason: "Rat King compatible lease checkpoint unavailable",
          })
      )
    );

  const readCursor = (name: string) =>
    fs.readFileString(cursorFile(name)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Cursor))),
      Effect.map((cursor) => cursor.afterSeq),
      Effect.option
    );

  const heartbeatFile = (name: string) =>
    path.join(settings.state, "readers", `${provisionLabel(name)}.json`);

  const retryHeartbeatFile = (pid: number) =>
    path.join(settings.state, "readers", "retries", `${pid}.json`);

  const readHeartbeat = (name: string) =>
    fs
      .readFileString(heartbeatFile(name))
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)),
        Effect.option
      );

  const readerAt = (now: number) =>
    Ref.get(state).pipe(
      Effect.map((reader) =>
        ReaderState.$is("Live")(reader) && Date.parse(reader.expiresAt) <= now
          ? ReaderState.Retrying({
              attempt: 0,
              name: Option.some(reader.name),
              reason: "Reader lease expired",
            })
          : reader
      )
    );

  const currentReader = Clock.currentTimeMillis.pipe(Effect.flatMap(readerAt));

  const publish = beatLock
    .withPermits(1)(
      Effect.gen(function* publishHeartbeat() {
        const beat = yield* Ref.get(heartbeat);
        const facts = yield* Ref.get(session);

        if (closing || Option.isNone(beat) || Option.isNone(facts)) {
          return;
        }

        const now = yield* Clock.currentTimeMillis;
        const reader = yield* readerAt(now);
        const current = yield* Ref.get(health);
        const lease = yield* Ref.get(leaseHealth);

        const value: ReaderHeartbeatValue = {
          acquisitionSince: instant(lease.acquisitionSince),
          generation: lease.generation,
          lastConsumeOk: current.lastConsumeOk.pipe(
            Option.map(instant),
            Option.getOrNull
          ),
          lastError: Option.getOrNull(current.lastError),
          leaseHeldSince: current.leaseHeldSince.pipe(
            Option.map(instant),
            Option.getOrNull
          ),
          leaseTtlMs: LEASE_TTL_MS,
          leaseUntil: lease.leaseUntil.pipe(
            Option.map(DateTime.makeUnsafe),
            Option.getOrNull
          ),
          name: beat.value.name,
          pid: facts.value.pid,
          retries: yield* Ref.get(retries),
          session: facts.value.session,
          startedAt: instant(beat.value.startedAt),
          state: reader._tag,
          updatedAt: instant(now),
        };

        if (Option.isSome(current.lastReason)) {
          Object.assign(value, {
            lastReason: current.lastReason.value
              .replaceAll(/\s+/gu, " ")
              .trim()
              .slice(0, 240),
          });
        }

        const owner = (facts.value.owner ?? Option.none()).pipe(
          Option.filter(Schema.is(AgentName))
        );

        if (Option.isSome(owner)) {
          Object.assign(value, { owner: owner.value });
        }

        const json = yield* Schema.encodeEffect(HeartbeatJson)(value);

        for (const file of [
          heartbeatFile(beat.value.name),
          retryHeartbeatFile(facts.value.pid),
        ]) {
          yield* fs.makeDirectory(path.dirname(file), {
            mode: 0o700,
            recursive: true,
          });
          yield* replacePrivateFile(fs, path, file, json);
        }
      })
    )
    .pipe(
      Deadline.timeout(Deadline.LEASE_MS),
      Effect.tapError(() =>
        Effect.logWarning("Rat King reader heartbeat not written")
      ),
      Effect.ignore
    );

  const retireHeartbeat = beatLock.withPermits(1)(
    Effect.gen(function* retireHeartbeat() {
      closing = true;

      const beat = yield* Ref.get(heartbeat);
      const facts = yield* Ref.get(session);

      if (Option.isNone(beat) || Option.isNone(facts)) {
        return;
      }

      const file = heartbeatFile(beat.value.name);

      const written = yield* fs
        .readFileString(file)
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)),
          Effect.option
        );

      if (Option.exists(written, (saved) => saved.pid === facts.value.pid)) {
        yield* fs.remove(file).pipe(Effect.ignore);
      }

      yield* fs.remove(retryHeartbeatFile(facts.value.pid)).pipe(Effect.ignore);
    })
  );

  const setState = (next: ReaderState) =>
    Ref.set(state, next).pipe(
      Effect.andThen(activity.mark),
      Effect.andThen(Ref.get(session)),
      Effect.flatMap((facts) =>
        Effect.try(() => {
          if (Option.isSome(facts)) {
            facts.value.onState?.(next);
          }
        }).pipe(Effect.ignore)
      ),
      Effect.andThen(publish)
    );

  const consumed = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      Ref.update(health, (current) => ({
        ...current,
        lastConsumeOk: Option.some(now),
      }))
    ),
    Effect.andThen(activity.mark)
  );

  const recordFailure = (failure: MailboxClientError) =>
    Ref.update(health, (current) => ({
      ...current,
      lastError: Option.some(errorTag(failure)),
      lastReason: Option.some(reasonOf(failure)),
    }));

  const quarantineDir = (name: string) =>
    path.join(settings.state, "quarantine", provisionLabel(name));

  const notices = new Map<string, UnopenedNotice>();

  let observeUnopened: ((notice: UnopenedNotice) => void) | undefined;

  const noticeFor = Effect.fn("RatKing.noticeFor")(function* noticeFor(
    name: string
  ) {
    const notice =
      notices.get(name) ??
      (yield* unopenedNotice({
        dir: quarantineDir(name),
        file: path.join(
          settings.state,
          "unopened-told",
          `${provisionLabel(name)}.json`
        ),
        nameOf: directory.nameOf,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path)
      ));

    notices.set(name, notice);
    observeUnopened?.(notice);

    return notice;
  });

  const writeCursor = (name: string, afterSeq: number) =>
    Schema.encodeEffect(Schema.fromJsonString(Cursor))({ afterSeq }).pipe(
      Effect.flatMap((json) => writePrivateJson(cursorFile(name), json)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError(() => Effect.logWarning("Rat King cursor not written")),
      Effect.ignore
    );

  const supervise = <A, E extends { readonly _tag: string }, R>(
    name: Option.Option<string>,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, never, R> =>
    superviseRetries(effect, attempts, (failure, { attempt, notice, reason }) =>
      Effect.gen(function* failedAttempt() {
        yield* Ref.update(health, (current) => ({
          ...current,
          lastError: Option.some(errorTag(failure)),
          lastReason: Option.some(reason),
        }));

        const next = ReaderState.Retrying({ attempt, name, reason });

        if (Option.isSome(notice)) {
          Object.assign(next, { notice: notice.value });
        }

        yield* setState(next);

        yield* readerRetryDelay(attempt).pipe(Effect.flatMap(Effect.sleep));
      })
    );

  const senderOf = Effect.fn("RatKing.replySender")(function* senderOf(
    record: Received
  ) {
    if (record.via !== undefined) {
      return Option.some(record.via.desk);
    }

    const claimed = Option.liftPredicate(
      record.from,
      (from) =>
        Schema.is(AgentName)(from) &&
        didFor(settings.didTemplate, settings.reserved, from) === record.did
    );

    return Option.orElse(yield* directory.nameOf(record.did), () => claimed);
  });

  const askedByUs = (id: string) =>
    Deferred.isDone(asks).pipe(
      Effect.flatMap((open) =>
        open
          ? Deferred.await(asks).pipe(
              Effect.flatMap((journal) => journal.knows(id)),
              Effect.orElseSucceed(() => false)
            )
          : Effect.succeed(false)
      )
    );

  let shownBy: ShownBy | undefined;

  const shownForAnother = Effect.fn("RatKing.shownForAnother")(
    function* shownForAnother(id: string, did: string) {
      if (shownBy === undefined) {
        return false;
      }

      if ((yield* shownBy(localId(id, did))) !== undefined) {
        return true;
      }

      const shown = yield* shownBy(id);

      if (shown === undefined) {
        return false;
      }

      const { did: known, name } = shown;

      if (known !== undefined || name === undefined) {
        return known !== did;
      }

      const sender = yield* directory.resolve(name).pipe(Effect.option);

      return Option.getOrUndefined(sender)?.did !== did;
    }
  );

  const shownFrom = Effect.fn("RatKing.shownFrom")(function* shownFrom(
    id: string,
    person: string
  ) {
    const shown = shownBy === undefined ? undefined : yield* shownBy(id);

    if (shown === undefined) {
      return false;
    }

    const { did, name } = shown;
    const wanted = canonicalName(settings.reserved, person);

    return did === undefined
      ? name !== undefined && canonicalName(settings.reserved, name) === wanted
      : did === person || Option.contains(yield* directory.nameOf(did), wanted);
  });

  const claimId = Effect.fn("RatKing.claimId")(function* claimId(
    id: string,
    did: string
  ) {
    return yield* threads.claim(
      id,
      did,
      (yield* askedByUs(id)) || (yield* shownForAnother(id, did))
    );
  });

  const underOwnId = (original: Inbound) =>
    claimId(realId(original), original.did).pipe(
      Effect.map((claimed): Inbound => ({ ...original, ...claimed }))
    );

  const underOwnIds = (original: Option.Option<Inbound>) =>
    Option.match(original, {
      onNone: () => Effect.succeedNone,
      onSome: (value) => Effect.asSome(underOwnId(value)),
    });

  const inboundOf = (own: Self, message: OpenedMessage) =>
    Effect.gen(function* decodeInbound() {
      const payload = yield* decodePayload(message.body);

      const known = yield* directory.nameOf(
        message.via?.deskDid ?? message.senderDid
      );

      const claimed =
        message.via?.desk ??
        Option.match(payload, {
          onNone: () => Option.getOrElse(known, () => message.senderDid),
          onSome: (value) => canonicalName(settings.reserved, value.from),
        });

      const verified = verifiedSender({
        claimed,
        did: message.via?.deskDid ?? message.senderDid,
        known,
        reserved: settings.reserved,
        template: settings.didTemplate,
      });

      const to = Option.getOrUndefined(
        Option.flatMapNullishOr(payload, (value) => value.to)
      );

      const ccNames = Option.getOrUndefined(
        Option.flatMapNullishOr(payload, (value) => value.cc)
      );

      const cc = isCarbonCopy(
        message,
        { cc: ccNames, to },
        own.name,
        settings.reserved
      );

      const inbound = yield* underOwnId({
        ...custodyOf(message),
        body: Option.match(payload, {
          onNone: () => message.body,
          onSome: (value) => value.body,
        }),
        cc,
        copy: cc,
        did: message.senderDid,
        encrypted: message.encrypted ?? true,
        from: claimed,
        id: message.tid,
        kind: Option.getOrElse(
          Option.flatMapNullishOr(payload, (value) => value.kind),
          (): KindValue => "message"
        ),
        label: Option.flatMapNullishOr(payload, (value) => value.label),
        replyTo: Option.orElse(
          Option.flatMapNullishOr(
            payload,
            (value) => value.reply?.parent ?? value.replyTo
          ),
          () => Option.fromNullishOr(message.replyTo?.messageId)
        ),
        summary: Option.flatMapNullishOr(payload, (value) => value.summary),
        verified,
      });

      if (settings.attentionLevers === true) {
        Object.assign(inbound, {
          sender: senderName({
            claimed,
            did: message.via?.deskDid ?? message.senderDid,
            known,
            reserved: settings.reserved,
            template: settings.didTemplate,
            verified,
          }),
        });
      }

      if (Option.isSome(payload)) {
        if (payload.value.quiet !== undefined) {
          Object.assign(inbound, { quiet: payload.value.quiet });
        }

        if (payload.value.reply !== undefined) {
          Object.assign(inbound, { reply: payload.value.reply });
        }

        if (payload.value.cc !== undefined) {
          Object.assign(inbound, { ccNames: payload.value.cc });
        }

        if (to !== undefined) {
          Object.assign(inbound, { to });
        }

        if (payload.value.thread !== undefined) {
          Object.assign(inbound, { thread: payload.value.thread });
        }
      }

      const digest = digestFor(settings.ccDigestMinutes ?? {}, own.name);

      if (cc && Option.isSome(digest)) {
        Object.assign(inbound, { digestMinutes: digest.value });
      }

      return { inbound, payload };
    });

  const answeredAsk = Effect.fn("RatKing.answeredAsk")(function* answeredAsk(
    inbound: Inbound
  ) {
    if (
      inbound.cc ||
      inbound.copy === true ||
      inbound.kind === "ask" ||
      inbound.kind === "data"
    ) {
      return Option.none<PendingAskValue>();
    }

    const journal = yield* Deferred.await(asks);

    return yield* journal.match(inbound).pipe(
      Effect.catchTag("NotDelivered", () =>
        Effect.gen(function* cachedAsk() {
          yield* Effect.logWarning(
            "Rat King could not reconcile the ask journal; showing mail using cached asks."
          );
          const pending = yield* journal.pending;

          return Option.fromNullishOr(
            pending.find(
              (ask) =>
                ask.did === inbound.did &&
                Option.contains(inbound.replyTo, ask.id)
            )
          );
        })
      )
    );
  });

  const closeAsk = (id: string) =>
    Deferred.await(asks).pipe(
      Effect.flatMap((journal) => journal.ack(id)),
      Effect.catchTag("NotDelivered", (failure) =>
        Effect.logWarning("Rat King ask acknowledgment not saved", failure)
      )
    );

  const startIntake = (name: string, meta: MessageMeta) => {
    if (meta.late === true) {
      return Effect.void;
    }

    catchingUp();

    return writeCursor(name, meta.seq);
  };

  const intake =
    (own: Self, route: RelayRoute) =>
    (message: OpenedMessage, meta: MessageMeta) =>
      Effect.flatMap(claimId(message.tid, message.senderDid), ({ id }) =>
        Effect.gen(function* takeIn() {
          const displayKey = mailKey(message.senderDid, message.tid);

          const moveCursor = startIntake(own.name, meta);

          const checkpoint = yield* Deferred.make<boolean>();

          if (seen.get(displayKey) === undefined && !acknowledgments.has(id)) {
            acknowledgments.set(
              id,
              Deferred.await(checkpoint).pipe(Effect.andThen(meta.ackOutcome))
            );
            intakeMeta.set(id, {
              redelivered: meta.redelivered,
              seq: meta.seq,
            });
            const { inbound, payload } = yield* inboundOf(own, message);

            const decoded = yield* decodeRecord(message.body);

            const record = Option.isNone(payload)
              ? decoded
              : Option.none<LexiconRecordValue>();

            const turn = decoded.pipe(
              Option.flatMap((value) =>
                signedTurn(value, inbound.from, inbound.verified, {
                  alarmDid: settings.alarmCrashDid,
                  senderDid: inbound.did,
                })
              ),
              Option.map((value) =>
                JSON.stringify([value.turnId, value.state])
              ),
              Option.getOrUndefined
            );

            acknowledgments.set(
              id,
              Deferred.await(checkpoint).pipe(
                Effect.andThen(
                  displayed
                    .shown(displayKey, turn)
                    .pipe(
                      Effect.mapError(
                        (failure) =>
                          new MailboxClientError({ reason: reasonOf(failure) })
                      )
                    )
                ),
                Effect.andThen(meta.ackOutcome)
              )
            );

            if (displayed.skips(displayKey, turn)) {
              yield* meta.ackOutcome;

              if (Option.isNone(record)) {
                const original = yield* answeredAsk(inbound);

                if (Option.isSome(original)) {
                  yield* closeAsk(original.value.id);
                }
              }

              yield* moveCursor;
              yield* Deferred.succeed(checkpoint, true);
              acknowledgments.delete(id);

              return;
            }

            if (Option.isSome(record)) {
              yield* threads.remember(inbound);

              const direct: InboundRecord = {
                alarmCrashDid: settings.alarmCrashDid,
                cc: inbound.cc,
                did: inbound.did,
                encrypted: message.encrypted ?? true,
                from: inbound.from,
                id: inbound.id,
                record: record.value,
                replyTo: inbound.replyTo,
                verified: inbound.verified,
              };

              if (inbound.sender !== undefined) {
                Object.assign(direct, { sender: inbound.sender });
              }

              if (inbound.sharedId !== undefined) {
                Object.assign(direct, { sharedId: inbound.sharedId });
              }

              if (message.expiresAt !== undefined) {
                Object.assign(direct, { expiresAt: message.expiresAt });
              }

              yield* route.record(direct);
            } else {
              const original = yield* answeredAsk(inbound);

              if (Option.isSome(original)) {
                if (original.value.state !== "answered") {
                  Object.assign(inbound, { kind: "reply", quiet: false });
                }

                if (original.value.summary !== undefined) {
                  Object.assign(inbound, {
                    askSummary: original.value.summary,
                  });
                }

                const acknowledgment = acknowledgments.get(inbound.id);

                if (acknowledgment !== undefined) {
                  acknowledgments.set(
                    inbound.id,
                    acknowledgment.pipe(
                      Effect.tap(() => closeAsk(original.value.id))
                    )
                  );
                }
              }

              const settled =
                !inbound.cc &&
                inbound.copy !== true &&
                (yield* threads.settle(inbound));

              yield* threads.remember(inbound);

              yield* route.message(
                inbound,
                settled,
                message.encrypted ?? true,
                meta.redelivered
              );
            }

            seen.set(displayKey, true);
          }

          yield* moveCursor;
          yield* consumed;
          yield* Deferred.succeed(checkpoint, true);
        }).pipe(
          Effect.onError(() => Effect.sync(() => acknowledgments.delete(id))),
          Effect.ensuring(Effect.sync(reportDrain))
        )
      );

  let consumerStarts = 0;
  let freshStartReason = Option.none<string>();
  let freshStartWarned = false;

  const startedFresh = (step: string, cause: string) =>
    Effect.suspend(() => {
      const reason = `started fresh: ${step}: ${cause}`;
      freshStartReason = Option.some(reason);

      if (freshStartWarned) {
        return Effect.void;
      }

      freshStartWarned = true;

      return Effect.logWarning(reason);
    });

  const restoreStep = <A, E extends { readonly _tag: string }, R, E2, R2>(
    facts: SessionFacts | undefined,
    step: string,
    effect: Effect.Effect<A, E, R>,
    fallback: Effect.Effect<A, E2, R2>
  ) =>
    effect.pipe(
      Effect.catchCause((cause): Effect.Effect<A, E | E2, R2> => {
        if (facts?.successor !== true || Cause.hasInterrupts(cause)) {
          return Effect.failCause(cause);
        }

        const reason = Option.match(Cause.findErrorOption(cause), {
          onNone: () => Cause.pretty(cause),
          onSome: reasonOf,
        });

        return startedFresh(step, reason).pipe(Effect.andThen(fallback));
      })
    );

  const classify = Effect.fn("RatKing.classify")(function* classify(
    own: Self,
    message: OpenedMessage,
    how: Seen = "arrived"
  ) {
    const { inbound, payload } = yield* inboundOf(own, message);

    const record = Option.isNone(payload)
      ? yield* decodeRecord(message.body)
      : Option.none<LexiconRecordValue>();

    yield* threads.remember(inbound, how);

    if (Option.isNone(record)) {
      return inbound;
    }

    const direct: InboundRecord = {
      alarmCrashDid: settings.alarmCrashDid,
      cc: inbound.cc,
      did: inbound.did,
      encrypted: message.encrypted ?? true,
      from: inbound.from,
      id: inbound.id,
      record: record.value,
      replyTo: inbound.replyTo,
      verified: inbound.verified,
    };

    if (inbound.sender !== undefined) {
      Object.assign(direct, { sender: inbound.sender });
    }

    if (inbound.sharedId !== undefined) {
      Object.assign(direct, { sharedId: inbound.sharedId });
    }

    if (message.expiresAt !== undefined) {
      Object.assign(direct, { expiresAt: message.expiresAt });
    }

    if (inbound.reply !== undefined) {
      Object.assign(direct, { reply: inbound.reply });
    }

    if (inbound.thread !== undefined) {
      Object.assign(direct, { thread: inbound.thread });
    }

    return direct;
  });

  const openPeeked = Effect.fn("RatKing.openPeeked")(function* openPeeked(
    own: Self,
    client: Prepared,
    {
      envelope,
      receipt,
      seq,
    }: Pick<Defs.MessageEventValue, "envelope" | "receipt" | "seq">,
    refreshed?: Set<string>
  ) {
    const opened = yield* client.open(envelope, receipt).pipe(
      Effect.catch((error) => {
        if (refreshed?.has(envelope.aad.senderDid) === true) {
          return Effect.fail(error);
        }

        refreshed?.add(envelope.aad.senderDid);

        return client.refresh(envelope.aad.senderDid).pipe(
          Effect.andThen(client.open(envelope, receipt)),
          Effect.mapError(() => error)
        );
      }),
      Effect.result
    );

    if (Result.isFailure(opened)) {
      return Result.fail({
        id: envelope.aad.messageId,
        reason: opened.failure.reason,
        senderDid: envelope.aad.senderDid,
        seq,
      });
    }

    const message = opened.success;

    return Result.succeed({
      encrypted: message.encrypted ?? true,
      received: yield* classify(own, message, "looked"),
      redelivered: receipt.state === "delivered",
      seq,
      state: receipt.state,
    });
  });

  const waitingBatch = Effect.fn("RatKing.waitingBatch")(function* waitingBatch(
    own: Self,
    held?: LeaseFence,
    fixedHead?: number
  ) {
    const events: (Defs.MessageEventValue & {
      readonly $type: "sh.mschf.ratking.defs#messageEvent";
    })[] = [];

    const listed = new Set<number>();
    let throughSeq: number | undefined = fixedHead;
    let beforeSeq: number | undefined;

    do {
      const params = yield* Schema.decodeUnknownEffect(Waiting.Params)({
        recipientDid: own.did,
        ...(held === undefined
          ? undefined
          : { generation: held.generation, leaseId: held.leaseId }),
        ...(throughSeq === undefined ? undefined : { throughSeq }),
        ...(beforeSeq === undefined ? undefined : { beforeSeq }),
      }).pipe(
        Effect.mapError(
          () => new MailboxClientError({ reason: "Invalid waiting mail query" })
        )
      );

      const firstPage = throughSeq === undefined;

      const page: Waiting.OutputValue | null = yield* Transport.use(
        (transport) => listWaiting(transport, params)
      ).pipe(
        Effect.provide(
          transportLayer(
            settings.endpoint,
            `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
            own.identity
          )
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.catchIf(
          (failure) =>
            firstPage &&
            failure.status === 404 &&
            failure.error === "InvalidRequest",
          () =>
            Effect.logWarning(
              "This mailbox does not support listWaiting. Reading only the first 1,000 events; later waiting letters may be missing."
            ).pipe(Effect.as(null))
        )
      );

      if (page === null) {
        return null;
      }

      if (
        (throughSeq !== undefined && page.throughSeq !== throughSeq) ||
        (page.nextBeforeSeq !== undefined &&
          page.nextBeforeSeq >
            (beforeSeq === undefined ? page.throughSeq : beforeSeq - 1))
      ) {
        return yield* new MailboxClientError({
          reason: "Waiting mail cursor did not advance",
        });
      }

      for (const seq of page.listed) {
        listed.add(seq);
      }

      for (const { admissionSeq, envelope, receipt } of page.messages) {
        events.push({
          $type: "sh.mschf.ratking.defs#messageEvent",
          envelope,
          receipt,
          seq: admissionSeq,
        });
      }

      ({ throughSeq, nextBeforeSeq: beforeSeq } = page);
    } while (beforeSeq !== undefined);

    return { events: events.toReversed(), listed, throughSeq };
  });

  const consumeOnce = (
    own: Self,
    facts: SessionFacts,
    route: RelayRoute,
    refreshAttention: AttentionApi["refresh"],
    startedAt: number,
    budget: IntakeBudget,
    startup: { offered: boolean; head?: number; readonly kept: RelayRoute }
  ) =>
    Effect.gen(function* consumeLease() {
      const leases = path.join(settings.state, "leases", "readers");
      yield* lockReader(leases, own.did, facts.session);

      if (consumerStarts > 0) {
        yield* retryMetric(own.name)("consumeReconnect");
      }

      consumerStarts += 1;
      const acquisitionSince = yield* Clock.currentTimeMillis;
      yield* Ref.update(leaseHealth, (current) => ({
        ...current,
        acquisitionSince,
      }));
      yield* setState(ReaderState.Acquiring({ did: own.did, name: own.name }));

      const handle = yield* ownIdentity(own.identity);

      const client = yield* prepare({
        endpoint: settings.endpoint,
        onRetryMetric: retryMetric(own.name),
        own: handle,
        peers: peersOf(yield* directory.documents),
        serviceDid: settings.serviceDid,
      });

      const saved = yield* readCursor(own.name);

      const afterSeq = Option.isSome(saved)
        ? saved.value
        : (startup.head ?? (yield* client.head));

      const show = facts.t3Thread === undefined ? facts.showWaiting : undefined;

      const file = path.join(
        settings.state,
        "earlier",
        `${provisionLabel(own.name)}.json`
      );

      const listFailure = Effect.logWarning(
        "Earlier mail could not be listed. Use ratking inbox to check."
      );

      if (Option.isNone(saved)) {
        startup.head = afterSeq;

        if (show !== undefined && afterSeq > 0) {
          yield* beginList(file, own.did, afterSeq).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.catch(() => listFailure)
          );
        }

        yield* writeCursor(own.name, afterSeq);
      }

      const journal = yield* readerLeaseJournal(leases, own.did, facts.session);

      const legacy =
        facts.successor === true
          ? Option.none()
          : yield* readLease(own.name, own.did, facts.session);

      const pending = yield* journal.pending(legacy);

      const checkpointLegacy = (lease: Lease.MainValue) =>
        writeLegacyLease(own.name, {
          did: own.did,
          generation: lease.generation,
          leaseId: lease.leaseId,
          session: facts.session,
        });

      const waiting = waitingLetters({
        dir: quarantineDir(own.name),
        list: client.mailbox.list,
        name: own.name,
        notice: yield* noticeFor(own.name),
        recovery: client,
      });

      const options: ConsumeOptions = {
        ackOnReturn: false,
        acquireAttempt: pending.attempt,
        afterSeq,
        beside: (offer) =>
          waiting
            .beside(offer)
            .pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path)
            ),
        failOnHeld: true,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: facts.session,
        },
        leaseName: own.name,
        onAcquired: (lease) =>
          checkpointLegacy(lease).pipe(Effect.andThen(journal.save(lease))),
        onAttentionReceipt: () =>
          refreshAttention.pipe(
            Deadline.timeout("2 seconds"),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Rat King attention refresh failed; retained current levers",
                cause
              )
            )
          ),
        onDrained: () =>
          recordPivot.pipe(
            Deadline.timeout(Deadline.REQUEST_MS),
            Effect.tap(() =>
              Effect.sync(() => {
                caughtUp = true;
                reportDrain();
              })
            ),
            Effect.mapError(
              (failure) => new MailboxClientError({ reason: reasonOf(failure) })
            )
          ),
        onLease: (lease, progress, source) =>
          Effect.gen(function* restoreReader() {
            if (source !== "acquire") {
              return;
            }

            catchingUp();

            yield* directory.clearRetired(own.name).pipe(
              Effect.tapError((failure) =>
                Effect.logWarning(
                  "Lease acquired; local retired overlay clear failed",
                  { reason: failure.reason }
                )
              ),
              Effect.ignore
            );

            const priorReader = yield* restoreStep(
              facts,
              "parent journal",
              readReader(own.name),
              Effect.succeed(Option.none<typeof ReaderJournal.Type>())
            );

            const identity = {
              did: own.did,
              keyReference: JSON.stringify(publicDocument(own.identity)),
              name: own.name,
            };

            if (facts.successor === true && Option.isNone(priorReader)) {
              yield* startedFresh(
                "parent journal",
                `parent ${facts.succeeds ?? "unknown"} journal is unavailable`
              );
            }

            yield* Effect.succeed(
              Option.isNone(priorReader) ||
                sameReaderIdentity(priorReader.value, identity)
            ).pipe(
              Effect.filterOrFail(
                (valid) => valid,
                () =>
                  refused("NoIdentity")(
                    "Reader journal identity mismatch; successor not started"
                  )
              )
            );
            yield* Effect.succeed(
              facts.successor !== true ||
                facts.succeeds === undefined ||
                Option.isNone(priorReader) ||
                priorReader.value.session === facts.succeeds ||
                priorReader.value.session === facts.session
            ).pipe(
              Effect.filterOrFail(
                (valid) => valid,
                () =>
                  refused("Refused")(
                    "Reader journal belongs to an unrelated session; successor not started"
                  )
              )
            );

            yield* restoreStep(
              facts,
              "threads.open",
              threads.open(own.name),
              Effect.void
            );
            yield* restoreStep(
              facts,
              "asks.reload",
              (yield* Deferred.await(asks)).reload,
              Effect.void
            );

            const freshDisplay = Effect.suspend(() =>
              displayed.restore({
                ...identity,
                generation: lease.generation,
                pending: { inbound: [], outbound: [] },
                session: facts.session,
                shownIds: [],
                shownTurns: [],
              })
            );

            yield* restoreStep(
              facts,
              "displayed.restore",
              Effect.gen(function* restoreDisplay() {
                const inherited = Option.isNone(freshStartReason)
                  ? priorReader
                  : Option.none();

                yield* displayed.restore({
                  ...identity,
                  generation: lease.generation,
                  pending: yield* pendingIds,
                  session: facts.session,
                  shownIds: Option.isSome(inherited)
                    ? inherited.value.shownIds
                    : [],
                  shownTurns: Option.isSome(inherited)
                    ? inherited.value.shownTurns
                    : [],
                });
              }),
              freshDisplay
            );
            yield* restoreStep(
              facts,
              "displayed.checkpoint",
              displayed.checkpoint,
              freshDisplay
            );

            pivotParent =
              facts.successor === true &&
              Option.isNone(freshStartReason) &&
              Option.isSome(priorReader) &&
              priorReader.value.session === facts.succeeds
                ? priorReader
                : Option.none();

            yield* Effect.addFinalizer(() =>
              displayed.checkpoint.pipe(
                Deadline.timeout(Deadline.LEASE_MS),
                Effect.ignore
              )
            );
            yield* Effect.addFinalizer(() => ackRetries.lastTry);
            freshStartReason = Option.none();

            if (show !== undefined && !startup.offered) {
              const refreshed = new Set<string>();

              const prepared = yield* recoverList({
                boundary: (through) => {
                  startup.head ??= through;
                },
                confirm: (throughSeq, exceptions) =>
                  Schema.decodeUnknownEffect(Confirm.Input)({
                    exceptions,
                    generation: lease.generation,
                    leaseId: lease.leaseId,
                    recipientDid: own.did,
                    throughSeq,
                  }).pipe(
                    Effect.flatMap((input) =>
                      Transport.use((transport) =>
                        confirmListing(transport, input)
                      )
                    ),
                    Effect.provide(
                      transportLayer(
                        settings.endpoint,
                        `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
                        own.identity
                      )
                    ),
                    Effect.provideService(HttpClient.HttpClient, http),
                    Effect.asVoid
                  ),
                fetch: (through) =>
                  waitingBatch(own, lease, through).pipe(
                    Effect.map((batch) =>
                      batch === null
                        ? null
                        : {
                            events: batch.events.toReversed(),
                            listed: batch.listed,
                          }
                    )
                  ),
                file,
                head: afterSeq,
                open: (event) =>
                  openPeeked(own, client, event, refreshed).pipe(
                    Effect.map((result) =>
                      Result.isSuccess(result) ? result.success.received : null
                    )
                  ),
                recipient: own.did,
                show: (list) =>
                  Effect.suspend(() => {
                    startup.offered = true;

                    return show(list);
                  }),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.timeout("10 seconds"),
                Effect.catchCause(() => listFailure.pipe(Effect.as(null)))
              );

              if (prepared !== null) {
                yield* prepared.pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                  Effect.catchCause(() => listFailure),
                  Effect.forkScoped
                );
              }
            }
          }).pipe(
            Effect.tapError((failure) =>
              Effect.logError("Reader restoration failed", failure)
            ),
            Effect.mapError(
              (failure) =>
                new MailboxClientError({
                  error:
                    facts.successor === true
                      ? "SuccessorUnproven"
                      : "MailboxUnavailable",
                  reason: reasonOf(failure),
                })
            ),
            Effect.andThen(Ref.get(lastLease)),

            Effect.tap((previous) =>
              Effect.sync(() => {
                if (
                  !Option.exists(
                    previous,
                    (held) => held.generation === lease.generation
                  )
                ) {
                  seen.clear();
                  acknowledgments.clear();
                  ackRetries.clear();
                  relayed.clear();
                }
              })
            ),
            Effect.andThen(
              Effect.all([
                Ref.set(heartbeat, Option.some({ name: own.name, startedAt })),
                Ref.update(leaseHealth, (current) => ({
                  ...current,
                  generation: lease.generation,
                  leaseUntil: Option.some(lease.expiresAt),
                })),
                Ref.set(attempts, 0),
                Ref.set(adopting, false),
                Ref.set(heldSince, Option.none()),
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) =>
                    Ref.update(health, (current) => ({
                      ...current,
                      lastConsumeOk: progress
                        ? Option.some(now)
                        : current.lastConsumeOk,
                      leaseHeldSince: Option.orElseSome(
                        current.leaseHeldSince,
                        () => now
                      ),
                    }))
                  )
                ),
                Ref.set(
                  fence,
                  Option.some({
                    did: own.did,
                    generation: lease.generation,
                    leaseId: lease.leaseId,
                  })
                ),
                Ref.set(
                  lastLease,
                  Option.some({
                    did: own.did,
                    generation: lease.generation,
                    leaseId: lease.leaseId,
                  })
                ),
                Ref.get(state).pipe(
                  Effect.flatMap((reader) =>
                    progress ||
                    source === "acquire" ||
                    ReaderState.$is("Live")(reader)
                      ? setState(
                          ReaderState.Live({
                            did: own.did,
                            expiresAt: lease.expiresAt,
                            generation: lease.generation,
                            name: own.name,
                          })
                        )
                      : Effect.void
                  )
                ),
              ])
            ),
            Effect.andThen(
              source === "acquire"
                ? Effect.void
                : checkpointLegacy(lease).pipe(Effect.ignore)
            ),
            Effect.andThen(activity.mark),
            Effect.andThen(progress ? budget.verified : Effect.void),
            Effect.asVoid
          ),
        onMissedCheck: (failure) =>
          Effect.andThen(recordFailure(failure), publish),
        onRetry: (failure) =>
          Effect.gen(function* retryReader() {
            catchingUp();

            const attempt = yield* Ref.updateAndGet(
              attempts,
              (count) => count + 1
            );

            yield* recordFailure(failure);
            yield* setState(
              ReaderState.Retrying({
                attempt,
                name: Option.some(own.name),
                reason: reasonOf(failure),
              })
            );
            yield* budget.failed;
          }),
        onSkip: ({ messageId, reason, senderDid, seq }) =>
          Effect.logWarning("Rat King skipped a delivery", {
            messageId,
            reason,
            recipient: own.name,
            senderDid,
            seq,
          }).pipe(
            Effect.tap(() => Effect.sync(catchingUp)),
            Effect.andThen(writeCursor(own.name, seq)),
            Effect.andThen(consumed)
          ),
        renders:
          facts.t3Thread === undefined
            ? RENDERS
            : [...RENDERS, T3_RELAY_RENDER],
        unopenable: (event, error, offerAgain) =>
          waiting
            .unopenable(event, error, offerAgain)
            .pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path)
            ),
      };

      if (pending.resume !== undefined) {
        Object.assign(options, { resume: { ...pending.resume, did: own.did } });
      }

      yield* client
        .consume(
          (message, meta) =>
            intake(
              own,
              show !== undefined &&
                startup.head !== undefined &&
                meta.redelivered &&
                meta.receiptSeq !== undefined &&
                meta.receiptSeq <= startup.head
                ? startup.kept
                : route
            )(message, meta).pipe(
              Deadline.timeoutOrElse({
                duration: Deadline.REQUEST_MS,
                orElse: () =>
                  Effect.fail(intakeTimeout("Reader delivery timed out")),
              })
            ),
          options
        )
        .pipe(
          Effect.tapError((error) =>
            Schema.is(MailboxClientError)(error) &&
            error.error === "AcquireAttemptExpired"
              ? journal.begin(pending.resume)
              : Effect.void
          )
        );
    }).pipe(
      Effect.ensuring(
        Effect.all([
          Ref.set(fence, Option.none()),
          Ref.update(health, (current) => ({
            ...current,
            leaseHeldSince: Option.none(),
          })),
        ])
      ),
      Effect.scoped,
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, http)
    );

  const awaitSelf = Deferred.await(self).pipe(
    Deadline.timeoutOrElse({
      duration: "20 seconds",
      orElse: () =>
        Ref.get(state).pipe(
          Effect.flatMap((reader) =>
            Effect.fail(
              new NotDelivered({
                code: "NoIdentity",
                reason: ReaderState.$match(reader, {
                  Acquiring: () => "Identity not ready",
                  Live: () => "Identity not ready",
                  Minting: ({ name }) => `Still minting ${name}`,
                  Refused: ({ reason }) => reason,
                  Retrying: ({ reason }) => reason,
                  SendOnly: () => "Identity not ready",
                  Starting: ({ reason }) => reason,
                }),
              })
            )
          )
        ),
    })
  );

  const flushGate = yield* Semaphore.make(1);

  const outboxOf = (name: string) =>
    Outbox.outboxPaths(path, settings.state, provisionLabel(name));

  const withFiles = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    );

  const clientSession = `client-${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`;

  const originatingSession = Effect.gen(function* originatingSession() {
    const facts = yield* Ref.get(session);

    return Option.isSome(facts)
      ? facts.value.session
      : Option.getOrElse(yield* Ledger.senderSession, () => clientSession);
  });

  const outboxCount = (name: string) =>
    Outbox.count(outboxOf(name)).pipe(
      withFiles,
      Effect.orElseSucceed(() => 1)
    );

  const outboxSummary = (name: string) =>
    Outbox.summarize(outboxOf(name)).pipe(
      withFiles,
      Effect.mapError(reasonOf),
      Effect.result
    );

  const writeAhead = (
    own: Self,
    to: string,
    envelope: Defs.EncryptedEnvelopeValue,
    intent: WakeIntentValue,
    place: { readonly index: number; readonly stalled: Option.Option<string> }
  ) =>
    Effect.gen(function* writeAheadEntry() {
      const now = yield* Clock.currentTimeMillis;
      const timing = yield* OutboxTiming;

      const entry: Outbox.OutboxEntryValue = {
        deliverBy: now + timing.ttlMs,
        envelope,
        from: own.name,
        heldUntil: Option.isSome(place.stalled) ? 0 : now + timing.holdMs,
        intent,
        messageId: envelope.aad.messageId,
        queuedAt: now,
        reason: Option.getOrElse(place.stalled, () => "in flight"),
        senderDid: own.did,
        senderSession: yield* originatingSession,
        to,
        version: 1,
      };

      const file = yield* Outbox.enqueue(
        outboxOf(own.name),
        entry,
        place.index
      );

      return Option.some<Parked>({ entry, file, id: entry.messageId, to });
    }).pipe(
      withFiles,
      Effect.tapError((failure) =>
        Effect.logWarning("Rat King outbox write failed; sending without it", {
          reason: reasonOf(failure),
        })
      ),
      Effect.orElseSucceed(() => Option.none<Parked>())
    );

  const parkEntry = (parked: Parked, reason: string) =>
    Outbox.park(parked.file, parked.entry, reason).pipe(
      withFiles,
      Effect.tapError((failure) =>
        Effect.logWarning(
          "Rat King outbox park failed; flushes resume it later",
          {
            reason: reasonOf(failure),
          }
        )
      ),
      Effect.ignore
    );

  const settleEntry = (parked: Parked) =>
    Outbox.retire(outboxOf(parked.entry.from), parked.file).pipe(
      withFiles,
      Effect.tapError((failure) =>
        Effect.logError(
          "Rat King outbox entry neither cleared nor marked settled; a flush may replay it",
          {
            reason: reasonOf(failure),
          }
        )
      ),
      Effect.ignore
    );

  const submitParked =
    (client: Prepared, own: Self) =>
    (entry: Outbox.OutboxEntryValue): Effect.Effect<SendOutcome> =>
      Effect.gen(function* submitParkedEntry() {
        const held = yield* Ref.get(fence);

        const outcome = yield* client.sendSealed(
          entry.envelope,
          Option.getOrUndefined(held),
          entry.intent
        );

        if (
          Option.isSome(held) ||
          !SendOutcomes.$is("Rejected")(outcome) ||
          outcome.error.error !== "LeaseMismatch" ||
          !(yield* Ref.get(adopting))
        ) {
          return outcome;
        }

        const resolved = yield* client
          .resolveLease(own.did)
          .pipe(Effect.option);

        return Option.isNone(resolved)
          ? outcome
          : yield* client.sendSealed(
              entry.envelope,
              {
                did: own.did,
                generation: resolved.value.generation,
                leaseId: resolved.value.leaseId,
              },
              entry.intent
            );
      }).pipe(
        Deadline.timeoutOrElse({
          duration: Deadline.REQUEST_MS,
          orElse: () =>
            Effect.succeed(
              SendOutcomes.Uncertain({
                error: new MailboxClientError({
                  error: "MailboxUnavailable",
                  reason: "Outbox replay timed out",
                }),
              })
            ),
        })
      );

  const flushOutbox = (own: Self): Effect.Effect<FlushReport> =>
    flushGate
      .withPermit(
        Effect.gen(function* replay() {
          const client = yield* prepare({
            endpoint: settings.endpoint,
            own: yield* ownIdentity(own.identity),
            peers: [],
            serviceDid: settings.serviceDid,
          });

          const report = yield* Outbox.flush(
            outboxOf(own.name),
            own.did,
            yield* ProcessProbe,
            submitParked(client, own)
          );

          yield* Effect.forEach(
            report.failed,
            (failure) =>
              Effect.logError("Rat King outbox gave up on a message", {
                code: failure.code,
                id: failure.messageId,
                reason: failure.reason,
                to: failure.to,
              }),
            { discard: true }
          );

          if (report.delivered.length > 0) {
            yield* Effect.logInfo("Rat King outbox delivered parked mail", {
              count: report.delivered.length,
              name: own.name,
            });
          }

          return report;
        }).pipe(
          Effect.scoped,
          Effect.provideService(HttpClient.HttpClient, http),
          withFiles
        )
      )
      .pipe(
        Effect.tapError((failure) =>
          Effect.logWarning("Rat King outbox flush failed", {
            reason: reasonOf(failure),
          })
        ),
        Effect.orElseSucceed(() => Outbox.emptyReport)
      );

  const backlogStall = (own: Self, queue: boolean) =>
    Effect.gen(function* backlogStallReason() {
      if (!queue) {
        return Option.none<string>();
      }

      const paths = outboxOf(own.name);
      const timing = yield* OutboxTiming;

      const waiting = yield* Outbox.backlog(paths).pipe(
        withFiles,
        Effect.orElseSucceed(() => false)
      );

      if (!waiting) {
        return Option.none<string>();
      }

      const open = yield* Outbox.gateOpen(paths, timing.flushFloorMs).pipe(
        withFiles,
        Effect.orElseSucceed(() => true)
      );

      return open
        ? (yield* flushOutbox(own)).stalled
        : Option.some("waiting behind earlier parked mail");
    });

  const nothingAdmitted = (own: Self, queued: readonly Parked[]) =>
    Effect.gen(function* nothingAdmittedFailure() {
      const [waiting] = queued;

      return yield* waiting === undefined
        ? refused("NotAttempted")("No delivery")
        : queuedFailure(waiting, yield* outboxCount(own.name));
    });

  const outboxTicker = (own: Self, facts: SessionFacts, deliver: Deliver) =>
    Effect.gen(function* tickOutbox() {
      const timing = yield* OutboxTiming;
      let stalls = 0;

      const ticks = Schedule.forever.pipe(
        Schedule.addDelay(() =>
          Random.nextBetween(0.5, 1).pipe(
            Effect.map((share) => {
              const ceiling = Math.min(
                timing.tickCapMs,
                timing.tickMs * 2 ** stalls
              );

              return Duration.millis(Math.round(ceiling * share));
            })
          )
        )
      );

      return yield* Effect.gen(function* flushPending() {
        const work = yield* Outbox.hasWork(outboxOf(own.name)).pipe(
          withFiles,
          Effect.orElseSucceed(() => true)
        );

        if (!work) {
          stalls = 0;

          return;
        }

        yield* Outbox.markFlushed(outboxOf(own.name), timing.flushFloorMs).pipe(
          withFiles
        );

        const report = yield* flushOutbox(own);

        stalls = Option.isSome(report.stalled) ? Math.min(stalls + 1, 4) : 0;

        yield* Effect.forEach(
          report.failed,
          (failure) =>
            deliver(
              {
                body: `🐀 ${failureNotice(failure)}`,
                cc: false,
                copy: failure.woke !== true,
                did:
                  failure.recipientDid === "" ? own.did : failure.recipientDid,
                from: failure.to === "" ? own.name : failure.to,
                id: `outbox-failed:${failure.messageId}`,
                kind: "message",
                label: Option.none(),
                noReply: true,
                replyTo: Option.none(),
                summary: Option.some(failureSummary(failure)),
                verified: true,
              },
              false
            ),
          { discard: true }
        );

        if (report.delivered.length > 0 || report.failed.length > 0) {
          yield* Effect.sync(() => facts.onOutbox?.(report));
        }
      }).pipe(Effect.schedule(ticks), Effect.asVoid);
    });

  const attention = yield* attentionReader(
    settings.attentionLevers === true,
    Effect.gen(function* attentionClient() {
      const own = yield* awaitSelf;

      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(own.identity),
        peers: [],
        serviceDid: settings.serviceDid,
      });

      return client.mailbox;
    }).pipe(Effect.scoped, Effect.provideService(HttpClient.HttpClient, http))
  );

  const issuerCall = (identity: RuntimeIdentity) => (request: XrpcRequest) =>
    Transport.use((transport) => transport.request(request)).pipe(
      Effect.provide(
        transportLayer(
          settings.endpoint,
          `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
          identity
        )
      ),
      Effect.provideService(HttpClient.HttpClient, http)
    );

  const unclear = (
    id: string,
    records: readonly Received[],
    alsoUsedBy: Iterable<string> = []
  ) =>
    Effect.gen(function* refuseUnclear() {
      const named: (MailRef & { readonly from: string })[] = [];

      for (const record of records) {
        const name = yield* senderOf(record);

        named.push({
          ...record,
          from: Option.getOrElse(name, () => record.did),
        });
      }

      for (const did of alsoUsedBy) {
        if (!named.some((mail) => mail.did === did)) {
          const name = yield* directory.nameOf(did);

          named.push({
            did,
            from: `${Option.getOrElse(name, () => did)}; ${CLOSED}`,
            id,
          });
        }
      }

      return yield* new AskFailed({
        code: "AmbiguousId",
        reason: `${sharedReason(id, named)}, or name the person with to. Nothing was sent`,
      });
    });

  const replyRecipient = Effect.fn("RatKing.replyRecipient")(
    function* replyRecipient(
      stored: Option.Option<Received>,
      sender: string,
      requested: string | undefined,
      identity: RuntimeIdentity
    ) {
      if (Option.isNone(stored) || requested === undefined) {
        return sender;
      }

      const record = stored.value;

      const targets = [
        { did: record.via?.deskDid ?? record.did, name: sender },
        ...[record.relay, record.threadRouter].filter(Predicate.isNotUndefined),
      ];

      const name = canonicalName(settings.reserved, requested);

      const matches = (did: string | undefined) =>
        targets.some((target) => target.did === did);

      const named = (candidate: string) =>
        targets.some(
          (target) =>
            canonicalName(settings.reserved, target.name) === candidate
        ) ||
        (Schema.is(AgentName)(candidate) &&
          matches(didFor(settings.didTemplate, settings.reserved, candidate)));

      if (matches(requested) || named(name)) {
        return sender;
      }

      const local = yield* directory.resolve(name).pipe(Effect.option);

      if (Option.exists(local, (entry) => matches(entry.did))) {
        return sender;
      }

      const [asked, ...destinations] = yield* Effect.forEach(
        [name, ...targets.map((target) => target.name)],
        (candidate) =>
          resolveRecipient(issuerCall(identity), candidate).pipe(
            Deadline.timeout(ROUTE_MS),
            Effect.orElseSucceed(() => Option.none<Route>())
          ),
        { concurrency: "unbounded" }
      );

      const route = Option.getOrUndefined(asked ?? Option.none<Route>());

      const same = (destination: Route) =>
        destination.name === name ||
        destination.name === route?.name ||
        (destination.did !== undefined &&
          (destination.did === requested || destination.did === route?.did));

      if (
        (route !== undefined && (matches(route.did) || named(route.name))) ||
        destinations.some((destination) => Option.exists(destination, same))
      ) {
        return sender;
      }

      return yield* refused("ReplyRecipientMismatch")(
        Option.isNone(local) && route === undefined
          ? `This reply goes to ${sender}, and Rat King couldn't check whether ${requested} is the same agent. Leave out to: to answer ${sender}.`
          : `Reply goes to ${sender}, not ${requested}. Leave out to: to answer ${sender}, or use send to wake ${requested}.`
      );
    }
  );

  const foreground = Deadline.timeoutOrElse({
    duration: Deadline.OPERATION_MS,
    orElse: () =>
      Effect.fail(
        refused("Uncertain")(
          "Caller deadline exceeded; admission may have reached the mailbox. Check pending/inbox before resending."
        )
      ),
  });

  const presenceOf = (
    did: string,
    lookup: Effect.Effect<PresenceValue, MailboxClientError>
  ) =>
    Effect.gen(function* presenceLineFor() {
      const now = yield* Clock.currentTimeMillis;
      const cached = presences.get(did);

      const value =
        cached !== undefined && now - cached.at < PRESENCE_TTL_MS
          ? cached.value
          : yield* lookup.pipe(
              Deadline.timeoutOption(yield* PresenceTimeout),
              Effect.orElseSucceed(() => Option.none<PresenceValue>()),
              Effect.tap((fresh) =>
                Effect.sync(() => {
                  presences.set(did, { at: now, value: fresh });
                })
              )
            );

      return value;
    }).pipe(
      Effect.catchCause(() => Effect.succeed(Option.none<PresenceValue>()))
    );

  const lookup = Effect.fn("RatKing.lookup")(function* lookup(
    identity: Parameters<typeof ownIdentity>[0],
    did: string,
    fresh?: boolean
  ) {
    const key = JSON.stringify([settings.endpoint, settings.serviceDid, did]);
    const cached = peerDocuments.get(key);
    const now = yield* Clock.currentTimeMillis;

    if (fresh !== true && cached !== undefined && now < cached.until) {
      return cached.document;
    }

    const document = yield* Effect.gen(function* fetchDocument() {
      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(identity),
        peers: [],
        serviceDid: settings.serviceDid,
      });

      return yield* client.refresh(did, "send");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, http),
      Deadline.timeoutOrElse({
        duration: ROUTE_MS,
        orElse: () =>
          Effect.fail(
            new MailboxClientError({ reason: "Peer directory timed out" })
          ),
      })
    );

    const at = yield* Clock.currentTimeMillis;

    peerDocuments.set(key, { document, until: at + PEER_TTL_MS });

    return document;
  });

  const unknownRecipient = Effect.fn("RatKing.unknownRecipient")(
    function* unknownRecipient(identity: RuntimeIdentity, name: string) {
      const retired = yield* directory.retired;
      const successor = retired[name]?.successor;
      const candidates = Object.keys(settings.reserved);

      if (successor === undefined) {
        const roles = listRoles(issuerCall(identity)).pipe(
          Effect.tap((entries) =>
            Effect.sync(() => {
              candidates.push(
                ...entries
                  .filter(({ target }) => retired[target] === undefined)
                  .map(({ name: role }) => role)
              );
            })
          ),
          Effect.ignore
        );

        const rows = Effect.gen(function* readLiveNames() {
          let cursor: string | undefined;
          const cursors = new Set<string>();

          for (;;) {
            const params = { limit: 100, status: "live" };

            if (cursor !== undefined) {
              Object.assign(params, { cursor });
            }

            const response = yield* issuerCall(identity)({
              input: undefined,
              method: "GET",
              nsid: ListNames.Method.nsid,
              params,
            });

            if (response.status !== 200) {
              return;
            }

            const output = yield* Schema.decodeUnknownEffect(ListNames.Output)(
              response.body
            );

            candidates.push(
              ...output.names
                .filter(
                  (entry) => entry.status === "live" && entry.name !== name
                )
                .map((entry) => entry.name)
            );

            if (output.cursor === undefined || cursors.has(output.cursor)) {
              return;
            }

            cursors.add(output.cursor);
            ({ cursor } = output);
          }
        }).pipe(Effect.ignore);

        yield* Effect.all([roles, rows], { concurrency: "unbounded" }).pipe(
          Deadline.timeout(ROUTE_MS),
          Effect.ignore
        );
      }

      const suggestion =
        successor ??
        closestName(
          name,
          candidates.filter(
            (candidate) =>
              candidate !== name && retired[candidate] === undefined
          )
        );

      return `${name} is not registered${suggestion === undefined ? "." : `; did you mean ${suggestion}?`} Nothing was sent to it.`;
    }
  );

  const recalled = (id: string, asker: string): Received => {
    const from = canonicalName(settings.reserved, asker);

    return {
      answered: false,
      ask: true,
      did: didFor(settings.didTemplate, settings.reserved, from),
      from,
      id,
      preview: "",
    };
  };

  const t3Refusal = (row: string, standing: Standing) => {
    const failure = refused("T3Undeliverable")(
      undeliverableReason(row, standing)
    );

    return Option.match(deskOnRecord(standing), {
      onNone: () => failure,
      onSome: (desk) =>
        new NotDelivered({ code: failure.code, desk, reason: failure.reason }),
    });
  };

  const lookupFault = (
    row: string,
    found: Standing,
    failure: { readonly _tag: string },
    now: number
  ) => {
    if (absent(failure) && stillMinting(found, now)) {
      return refused("T3LookupUnavailable")(
        `${row} was enrolled under 2 minutes ago and is still minting; nothing was sent`
      );
    }

    if (absent(failure)) {
      return t3Refusal(row, found);
    }

    return transient(failure)
      ? refused("T3LookupUnavailable")(
          `Could not check whether ${row} exists: ${lookupCause(failure)}; nothing was sent`
        )
      : refused("T3LookupRefused")(
          `The lookup of ${row} failed: ${lookupCause(failure)}; nothing was sent`
        );
  };

  const resolveRow = Effect.fn("RatKing.resolveRow")(function* resolveRow(
    identity: RuntimeIdentity,
    row: string,
    requested: string,
    routedDid: string | undefined,
    copy: boolean,
    gate: {
      readonly unchecked: () => boolean;
      readonly warn: Effect.Effect<void>;
    }
  ): Effect.fn.Return<Target, NotDelivered> {
    const standing = isThreadName(row)
      ? Option.some(
          yield* standingOf(row).pipe(
            services,
            Effect.mapError((failure) =>
              refused("T3SeatUnreadable")(
                `${reasonOf(failure)}; nothing was sent`
              )
            )
          )
        )
      : Option.none<Standing>();

    const gone = standing.pipe(
      Option.filter((found) => Predicate.isTagged(found, "Gone"))
    );

    if (Option.isSome(gone)) {
      return yield* t3Refusal(row, gone.value);
    }

    if (!Schema.is(AgentName)(row)) {
      return yield* refused("UnknownName")(
        `${requested} is not a valid Rat King name`
      );
    }

    const local = yield* directory.resolve(row).pipe(Effect.option);

    if (Option.isSome(local)) {
      return local.value;
    }

    const did =
      routedDid ?? didFor(settings.didTemplate, settings.reserved, row);

    if (gate.unchecked() && Option.isNone(standing)) {
      return { did, name: row };
    }

    const document = yield* lookup(identity, did).pipe(Effect.result);

    if (Result.isSuccess(document)) {
      yield* directory.record(row, document.success).pipe(Effect.ignore);

      return { did, document: document.success, name: row };
    }

    if (document.failure.error === "Retired") {
      return yield* refused("Retired")(document.failure.reason);
    }

    if (Option.isSome(standing)) {
      const now = yield* Clock.currentTimeMillis;

      return yield* lookupFault(row, standing.value, document.failure, now);
    }

    if (notRegistered(document.failure)) {
      if (copy) {
        return yield* refused("UnknownName")(`${requested} is not registered`);
      }

      return yield* refused("UnknownName")(
        yield* unknownRecipient(identity, requested)
      );
    }

    yield* gate.warn;

    return { did, name: row };
  });

  const optionalCopy = (skip: boolean, name: string, failure: NotDelivered) =>
    skip
      ? Effect.logWarning("T3 copy skipped: recipient could not be resolved", {
          name,
        }).pipe(Effect.as(Option.none<Target>()))
      : Effect.fail(failure);

  const resolveTarget = Effect.fn("RatKing.resolveTarget")(
    function* resolveTarget(
      identity: Parameters<typeof ownIdentity>[0],
      name: string,
      copy: boolean,
      gate: Parameters<typeof resolveRow>[5]
    ) {
      const route = yield* resolveRecipient(issuerCall(identity), name).pipe(
        Deadline.timeoutOrElse({
          duration: ROUTE_MS,
          orElse: () => Effect.succeed(Option.none<Route>()),
        }),
        Effect.mapError((refusal) => refused(refusal.code)(refusal.reason)),
        Effect.result
      );

      if (Result.isFailure(route)) {
        return yield* optionalCopy(
          copy && isThreadName(name),
          name,
          route.failure
        );
      }

      const forwarded = route.success.pipe(
        Option.filter((item) => item.chain.length > 1)
      );

      const row = Option.match(forwarded, {
        onNone: () => name,
        onSome: (destination) => destination.name,
      });

      const did = Option.getOrUndefined(
        Option.flatMapNullishOr(route.success, (item) => item.did)
      );

      const resolved = yield* resolveRow(
        identity,
        row,
        name,
        did,
        copy,
        gate
      ).pipe(Effect.result);

      if (Result.isFailure(resolved)) {
        if (copy && resolved.failure.code === "UnknownName") {
          yield* Effect.logWarning(`CC skipped: ${resolved.failure.reason}`);

          return Option.none<Target>();
        }

        return yield* optionalCopy(
          copy && isThreadName(row),
          name,
          resolved.failure
        );
      }

      const found = resolved.success;

      return Option.some(
        Option.isSome(forwarded) ? { ...found, name, resolvedTo: row } : found
      );
    }
  );

  const hasRecipientKey = Effect.fn("RatKing.hasRecipientKey")(
    function* hasRecipientKey(target: Target, encrypt: boolean, copy: boolean) {
      if (!encrypt || target.document !== undefined) {
        return true;
      }

      const reason = `No trusted encryption key for ${target.name}; cannot send encrypted mail`;

      if (!copy) {
        return yield* refused("NotAttempted")(`${reason}. Nothing was sent.`);
      }

      yield* Effect.logWarning(`CC skipped: ${reason}`);

      return false;
    }
  );

  const checkAdmission = Effect.fn("RatKing.checkAdmission")(
    function* checkAdmission(
      identity: RuntimeIdentity,
      target: Target,
      primary: Target,
      outcome: SendOutcome
    ) {
      if (
        !SendOutcomes.$is("Rejected")(outcome) ||
        !notRegistered(outcome.error)
      ) {
        return true;
      }

      if (target === primary) {
        return yield* refused("UnknownName")(
          yield* unknownRecipient(identity, target.name)
        );
      }

      yield* Effect.logWarning(
        `CC refused at admission: ${targetRow(target)} is not registered`
      );

      return false;
    }
  );

  const sentIdFile = (own: Self, id: string) =>
    path.join(
      settings.state,
      "t3-sent",
      provisionLabel(own.name),
      `${id}.json`
    );

  const transmitQueued = Effect.fn("RatKing.transmit")(function* transmit<B>(
    to: string,
    body: string | LexiconRecordValue,
    options: SendOptions,
    before: (id: string, did: string) => Effect.Effect<B, NotDelivered>,
    omitSelf = false,
    policy?: AnswerPolicy
  ) {
    if (!(yield* Deferred.isDone(self))) {
      yield* reportPhase(options, SendPhase.Identity());
    }

    const own = yield* awaitSelf;

    if (
      !Schema.is(Schema.String)(body) &&
      body.$type === "sh.mschf.agentgraph.turn" &&
      Option.isNone(signedTurn(body, own.name, true))
    ) {
      return yield* refused("NotAttempted")(
        "Turn record must decode and match the signed sender, unless operator"
      );
    }

    const names = [
      ...new Set(
        [to, ...(options.cc ?? [])].map((name) =>
          canonicalName(settings.reserved, name)
        )
      ),
    ];

    const targets: Target[] = [];
    const droppedCc: string[] = [];
    const isText = Schema.is(Schema.String)(body);
    const encrypt = options.encrypt ?? (isText ? settings.encrypt : true);
    let warned = false;

    const warn = Effect.gen(function* warnOnce() {
      if (!warned) {
        warned = true;

        yield* Effect.logWarning(
          "Recipient directory check unavailable; continuing where possible with existing routing and keys"
        );
      }
    });

    const selfWake =
      !isText && Option.isSome(Schema.decodeUnknownOption(Wake.Main)(body));

    const resolvedTargets = yield* Effect.forEach(
      names,
      (name, index) =>
        reportPhase(options, SendPhase.Resolving({ name })).pipe(
          Effect.andThen(
            resolveTarget(own.identity, name, index !== 0, {
              unchecked: () => warned,
              warn,
            })
          ),
          Effect.map((resolved) => ({ copy: index !== 0, name, resolved }))
        ),
      { concurrency: 4 }
    );

    for (const { copy, name, resolved } of resolvedTargets) {
      if (Option.isNone(resolved)) {
        if (copy) {
          droppedCc.push(name);
        }

        continue;
      }

      const target = resolved.value;

      if (selfTarget(target, own, selfWake && !copy)) {
        if (omitSelf) {
          continue;
        }

        return yield* refused("Self")(
          "Cannot message this Pi's own name, including cc"
        );
      }

      if (!(yield* hasRecipientKey(target, encrypt, copy))) {
        droppedCc.push(name);

        continue;
      }

      if (!targets.some((known) => known.did === target.did)) {
        targets.push(target);
      }
    }

    const [primary] = targets;

    if (primary === undefined) {
      return yield* refused("NotAttempted")("No recipient");
    }

    const { quiet, hint } = replyDelivery(policy, options, primary.did);

    const addressed = ccLint({
      body: Option.liftPredicate(body, Schema.is(Schema.String)),
      ccOnPurpose: options.ccOnPurpose,
      kind: options.kind,
      names: targets.map((target) => target.name),
      summary: options.summary,
    });

    if (Option.isSome(addressed)) {
      return yield* new NotDelivered({
        addressed: addressed.value,
        code: "AskAimedAtCc",
        reason: ccRefusal(addressed.value),
      });
    }

    const accepted: Admitted[] = [];

    const checkReaders = Effect.fn("RatKing.checkReaders")(
      function* checkReaders(
        type: string,
        deliverable: readonly Target[],
        presence: (
          did: string
        ) => Effect.Effect<PresenceValue, MailboxClientError>
      ) {
        for (const target of deliverable) {
          const current = yield* presenceOf(target.did, presence(target.did));

          const reason = readerCannotRender(
            target.name,
            type,
            Option.getOrUndefined(current)
          );

          if (reason !== undefined) {
            return yield* refused("ReaderCannotRender")(reason);
          }
        }

        return yield* Effect.void;
      }
    );

    const checkT3Relays = Effect.fn("RatKing.checkT3Relays")(
      function* checkT3Relays(client: Prepared) {
        const deliverable: Target[] = [];

        for (const target of targets) {
          const name = target.resolvedTo ?? target.name;

          if (!isThreadName(name)) {
            deliverable.push(target);

            continue;
          }

          const presence = yield* client
            .presence(target.did)
            .pipe(Effect.result);

          if (Result.isFailure(presence)) {
            if (target !== primary) {
              yield* Effect.logWarning(
                "Could not check the T3 relay for a copy; copy skipped",
                { name }
              );

              droppedCc.push(target.name);

              continue;
            }

            return yield* refused("T3LookupUnavailable")(
              `Could not check the live relay for ${name}: ${lookupCause(presence.failure)}; nothing was sent`
            );
          }

          const current = presence.success;

          if (current.held && current.renders === undefined) {
            yield* Effect.logWarning(
              "T3 relay capability unavailable on this mailbox version",
              { name }
            );

            deliverable.push(target);

            continue;
          }

          if (
            !current.held ||
            current.renders?.includes(T3_RELAY_RENDER) !== true
          ) {
            if (target !== primary) {
              yield* Effect.logWarning("T3 copy skipped: no live relay", {
                name,
              });

              droppedCc.push(target.name);

              continue;
            }

            const standing = yield* standingOf(name).pipe(
              services,
              Effect.option
            );

            const desk = standing.pipe(Option.flatMap(deskOnRecord));

            const reason = `T3Undeliverable: ${name} has no live T3 relay`;

            return yield* Option.match(desk, {
              onNone: () =>
                refused("T3Undeliverable")(
                  `${reason}; its desk is not known on this host`
                ),
              onSome: (deskName) =>
                new NotDelivered({
                  code: "T3Undeliverable",
                  desk: deskName,
                  reason: `${reason}; its desk is ${deskName}`,
                }),
            });
          }

          deliverable.push(target);
        }

        return deliverable;
      }
    );

    const queue = options.queue === true;
    const queued: Parked[] = [];
    const inFlight = new Map<string, Parked>();

    const warningsOf = (): RecipientWarnings => {
      const warnings = {};

      if (warned) {
        Object.assign(warnings, { directoryUnchecked: true });
      }

      if (droppedCc.length > 0) {
        Object.assign(warnings, { droppedCc });
      }

      if (queued.length > 0) {
        Object.assign(warnings, { queuedCc: queued.map(({ to: row }) => row) });
      }

      return warnings;
    };

    return yield* Effect.gen(function* sealAndSend() {
      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(own.identity),
        peers: targets.flatMap((target) =>
          target.document === undefined ? [] : [target.document]
        ),
        serviceDid: settings.serviceDid,
      });

      const deliverable = yield* checkT3Relays(client);

      const textBody = Match.value(body).pipe(
        Match.when(Match.string, (text) => Option.some(text)),
        Match.orElse(() => Option.none<string>())
      );

      yield* reportPhase(options, sealingPhase(encrypt));

      const replyTo =
        options.replyTo === undefined
          ? undefined
          : yield* Schema.decodeUnknownEffect(Schema.toType(Defs.MessageRef))(
              options.replyTo
            );

      const reply = Option.getOrUndefined(yield* replyFor(options.replyTo));

      let json = yield* Match.value(body).pipe(
        Match.when(Match.string, () => Effect.succeed(Option.none<string>())),
        Match.orElse((record) =>
          Schema.encodeEffect(RecordJson)(record).pipe(Effect.map(Option.some))
        )
      );

      const encodeForId = (id: string) => {
        if (Option.isSome(json)) {
          return json.value;
        }

        const payload: PayloadValue = {
          body: Option.getOrElse(textBody, () => ""),
          cc:
            options.copyTo === undefined
              ? deliverable.slice(1).map(targetRow)
              : deliverable.map(targetRow),
          from: own.name,
          thread: options.thread ?? id,
          to: options.copyTo ?? targetRow(primary),
        };

        const label = (own.label?.() ?? Option.none<string>()).pipe(
          Option.map((text) => text.trim().slice(0, 256)),
          Option.filter((text) => text !== "")
        );

        if (Option.isSome(label)) {
          Object.assign(payload, { label: label.value });
        }

        if (quiet) {
          Object.assign(payload, { quiet: true });
        }

        if (options.kind !== undefined) {
          Object.assign(payload, { kind: options.kind });
        }

        if (reply !== undefined) {
          Object.assign(payload, {
            reply,
            replyTo: reply.parent,
            thread: reply.root,
          });
        }

        const summary = oneLineSummary(options.summary ?? "");

        if (summary !== "") {
          Object.assign(payload, { summary });
        }

        const text = Schema.encodeSync(PayloadJson)(payload);
        json = Option.some(text);

        return text;
      };

      if (options.kind === "data" || Option.isNone(textBody)) {
        const type = recordType(
          Option.getOrElse(json, () => Option.getOrElse(textBody, () => ""))
        );

        yield* checkReaders(type, deliverable, client.presence);
      }

      const envelopes: Defs.EncryptedEnvelopeValue[] = [];

      for (const target of deliverable) {
        envelopes.push(
          yield* client.seal(
            target.did,
            encodeForId,
            replyTo === undefined ? { encrypt } : { encrypt, replyTo }
          )
        );
      }

      const [first] = envelopes;

      if (first === undefined) {
        return yield* refused("NotAttempted")("No envelope");
      }

      const extra = yield* before(first.aad.messageId, primary.did);

      yield* reportPhase(options, SendPhase.Sending());
      yield* observed("dispatch", options.onDispatch);

      let stalled = yield* backlogStall(own, queue);

      const admitOne = (
        envelope: Defs.EncryptedEnvelopeValue,
        intent: WakeIntentValue,
        index: number,
        target: Target
      ) =>
        Effect.gen(function* admitEnvelope() {
          const holderFence = (outcome: SendOutcome) =>
            Effect.gen(function* adoptHolder() {
              if (
                !(
                  SendOutcomes.$is("Rejected")(outcome) &&
                  outcome.error.error === "LeaseMismatch"
                ) ||
                !(yield* Ref.get(adopting))
              ) {
                return outcome;
              }

              const resolved = yield* client
                .resolveLease(own.did)
                .pipe(Effect.option);

              return Option.isNone(resolved)
                ? outcome
                : yield* retryMetric(own.name)("sendRetry").pipe(
                    Effect.andThen(
                      client.send(envelope, {
                        ...intent,
                        fence: {
                          did: own.did,
                          generation: resolved.value.generation,
                          leaseId: resolved.value.leaseId,
                        },
                      })
                    )
                  );
            });

          const parked = queue
            ? yield* writeAhead(own, targetRow(target), envelope, intent, {
                index,
                stalled,
              })
            : Option.none<Parked>();

          if (Option.isSome(parked) && Option.isSome(stalled)) {
            queued.push(parked.value);

            return Option.none<SendOutcome>();
          }

          if (Option.isSome(parked)) {
            inFlight.set(parked.value.file, parked.value);
          }

          const triesFor = (outcome: SendOutcome) =>
            Option.isSome(parked) && SendOutcomes.$is("Uncertain")(outcome)
              ? QUEUE_TRIES
              : ADMISSION_TRIES;

          const attempt = (count: number): Effect.Effect<SendOutcome> =>
            Ref.get(fence).pipe(
              Effect.flatMap((held) =>
                Option.match(held, {
                  onNone: () =>
                    client
                      .send(envelope, intent)
                      .pipe(Effect.flatMap(holderFence)),
                  onSome: (current) =>
                    client.send(envelope, { ...intent, fence: current }),
                })
              ),
              (sent) =>
                Option.isNone(parked)
                  ? sent
                  : sent.pipe(
                      Deadline.timeoutOrElse({
                        duration: Deadline.REQUEST_MS,
                        orElse: () =>
                          Effect.succeed(
                            SendOutcomes.Uncertain({
                              error: new MailboxClientError({
                                error: "MailboxUnavailable",
                                reason:
                                  "Mailbox did not answer within the request deadline",
                              }),
                            })
                          ),
                      })
                    ),
              Effect.flatMap((outcome) =>
                (SendOutcomes.$is("Uncertain")(outcome) ||
                  (SendOutcomes.$is("Rejected")(outcome) &&
                    outcome.error.error === "LeaseMismatch")) &&
                count < triesFor(outcome)
                  ? Effect.gen(function* retryAdmission() {
                      const delay = yield* AdmissionBackoff;

                      const pause = yield* delay(count);

                      if (
                        !(yield* Deadline.canAttempt(
                          Deadline.REQUEST_MS,
                          Duration.toMillis(pause)
                        ))
                      ) {
                        return outcome;
                      }

                      yield* reportPhase(
                        options,
                        SendPhase.Retrying({
                          attempt: count + 1,
                          reason: outcome.error.error ?? outcome._tag,
                        })
                      );
                      yield* Effect.sleep(pause);

                      if (!(yield* Deadline.canAttempt(Deadline.REQUEST_MS))) {
                        return outcome;
                      }

                      yield* retryMetric(own.name)("sendRetry");

                      return yield* attempt(count + 1);
                    })
                  : Effect.succeed(outcome)
              )
            );

          const outcome = yield* attempt(1);

          if (SendOutcomes.$is("Accepted")(outcome)) {
            const row = Ledger.admission(
              {
                from: own.name,
                senderSession: yield* originatingSession,
                to: targetRow(target),
              },
              outcome.receipt,
              yield* Clock.currentTimeMillis
            );

            const recorded = yield* Ledger.recordReceipt(
              settings.state,
              row
            ).pipe(withFiles);

            if (!recorded && Option.isSome(parked)) {
              yield* Outbox.deferReceipt(
                parked.value.file,
                parked.value.entry,
                row
              ).pipe(withFiles);
              inFlight.delete(parked.value.file);

              return Option.some(outcome);
            }
          }

          if (Option.isSome(parked)) {
            if (SendOutcomes.$is("Uncertain")(outcome)) {
              yield* parkEntry(parked.value, outcome.error.reason);
              stalled = Option.some(outcome.error.reason);
              queued.push(parked.value);
              inFlight.delete(parked.value.file);

              return Option.none<SendOutcome>();
            }

            inFlight.delete(parked.value.file);
            yield* settleEntry(parked.value);
          }

          if (
            !(yield* checkAdmission(own.identity, target, primary, outcome))
          ) {
            droppedCc.push(target.name);

            return Option.none<SendOutcome>();
          }

          return Option.some(outcome);
        });

      for (const [index, envelope] of envelopes.entries()) {
        const target = deliverable.find(
          (entry) => entry.did === envelope.aad.recipientDid
        );

        if (target === undefined) {
          return yield* refused("NotAttempted")("Missing sealed recipient");
        }

        const intent = routed(
          wakeIntent(
            options.kind,
            target.name === primary.name,
            quiet,
            Option.isNone(textBody),
            options.copyTo !== undefined
          ),
          target
        );

        if (options.critical !== undefined) {
          Object.assign(intent, { critical: options.critical });
        }

        const admitted = yield* admitOne(envelope, intent, index, target);

        if (Option.isNone(admitted)) {
          continue;
        }

        const outcome = admitted.value;

        const delivered = yield* SendOutcomes.$match(outcome, {
          Accepted: (answer) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => ({
                ...admissionOf(target, envelope.aad.messageId, answer.receipt),
                ...Option.match(unreadLine(answer, now), {
                  onNone: () => null,
                  onSome: (unread) => ({ unread }),
                }),
              }))
            ),
          NotAttempted: ({ reason }) =>
            Effect.fail(refused("NotAttempted")(reason)),
          Rejected: ({ error }) =>
            Effect.fail(
              error.error === "Retired"
                ? refused("Retired")(error.reason)
                : refused("Rejected")(
                    `${error.error ?? "Rejected"} (${error.status ?? "4xx"}): ${error.reason}`
                  )
            ),
          Uncertain: ({ error }) =>
            Effect.fail(
              refused("Uncertain")(
                `Admission not confirmed before the retry limit or caller deadline: ${error.reason}`
              )
            ),
        });

        if (isThreadName(own.name)) {
          yield* writePrivateJson(
            sentIdFile(own, delivered.id),
            JSON.stringify(own.did)
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.tapError(() =>
              Effect.logWarning(
                "Rat King could not record T3 send for reply priority",
                {
                  id: delivered.id,
                  name: own.name,
                }
              )
            ),
            Effect.ignore
          );
        }

        accepted.push(delivered);
      }

      const [admitted] = accepted;

      if (admitted === undefined) {
        return yield* nothingAdmitted(own, queued);
      }

      const now = yield* Clock.currentTimeMillis;

      const line = (yield* presenceOf(
        admitted.did,
        client.presence(admitted.did)
      )).pipe(Option.flatMap((presence) => presenceLine(presence, now)));

      const recipients = recipientLevels(
        primary.name,
        accepted.slice(1).map((target) => target.to),
        options.kind ?? "message",
        quiet
      ).map((recipient) => {
        const unread = accepted.find(
          (admission) => admission.to === recipient.name
        )?.unread;

        return unread === undefined ? recipient : { ...recipient, unread };
      });

      const warnings = warningsOf();

      const sealed = !plaintext(first);

      const delivered: Delivered = Option.match(line, {
        onNone: () => ({ ...admitted, ...warnings, recipients, sealed }),
        onSome: (presence) => ({
          ...admitted,
          ...warnings,
          presence,
          recipients,
          sealed,
        }),
      });

      const summary = oneLineSummary(options.summary ?? "");

      const sent: Sent = {
        body: Option.getOrElse(textBody, () =>
          Option.getOrElse(json, () => "")
        ),
        cc: accepted.slice(1).map((target) => target.to),
        ...warnings,
        encrypted: encrypt,
        from: own.name,
        kind: options.kind ?? "message",
        replyTo: options.replyTo?.messageId ?? null,
        summary: Option.isSome(textBody) && summary !== "" ? summary : null,
        thread: Option.match(Option.fromNullishOr(reply), {
          onNone: () => options.thread ?? first.aad.messageId,
          onSome: (ref) => ref.root,
        }),
        to: primary.name,
      };

      return { delivered: withHint(delivered, hint), extra, sent };
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, http),
      foreground,
      Effect.mapError((error) => {
        if (Schema.is(Queued)(error)) {
          return error;
        }

        const [cut] = [...inFlight.values(), ...queued];

        if (
          cut !== undefined &&
          accepted.length === 0 &&
          Schema.is(NotDelivered)(error) &&
          error.code === "Uncertain"
        ) {
          return queuedFailure(cut, inFlight.size + queued.length);
        }

        if (accepted.length > 0) {
          return refused("Partial")(
            `Accepted by ${accepted.map((entry) => `${entry.to} (id ${entry.id})`).join(", ")}; remaining delivery failed: ${reasonOf(error)}. Do not resend to accepted recipients.`
          );
        }

        return Schema.is(NotDelivered)(error)
          ? error
          : refused("NotAttempted")(reasonOf(error));
      }),
      (sending) => (queue ? settleBeforeCaller(sending) : sending)
    );
  });

  const dispatchReply = Effect.fn("RatKing.dispatchReply")(
    function* dispatchReply(
      to: string,
      body: string | LexiconRecordValue,
      options: SendOptions,
      attempt: ReturnType<typeof replyAttempt>,
      omitSelf: boolean
    ) {
      const ref = options.replyTo;
      let policy: AnswerPolicy = "unchanged";

      if (
        ref !== undefined &&
        Schema.is(Schema.String)(body) &&
        options.kind !== "data" &&
        options.copyTo === undefined
      ) {
        policy = isMessageId(ref.messageId)
          ? yield* answerPolicy(
              yield* awaitSelf,
              Option.getOrUndefined(
                yield* threads.lookup(ref.messageId, ref.senderDid)
              ),
              ref.messageId,
              ref.senderDid,
              options.quiet === true
            )
          : "unknown";
      }

      return yield* transmitQueued(
        to,
        body,
        options,
        attempt.start,
        omitSelf,
        policy
      ).pipe(attempt.observe);
    },
    Effect.scoped,
    services
  );

  const transmit = <B>(
    to: string,
    body: string | LexiconRecordValue,
    options: SendOptions,
    before: (id: string, did: string) => Effect.Effect<B, NotDelivered>,
    omitSelf = false
  ) =>
    transmitQueued(
      to,
      body,
      { ...options, queue: false },
      before,
      omitSelf
    ).pipe(
      Effect.catchTag("Queued", (queued) =>
        Effect.fail(refused("Uncertain")(queued.reason))
      )
    );

  const recipientsFor = (
    record: Received,
    ownName: string,
    options?: Pick<SendOptions, "cc"> & { readonly replyAll?: boolean }
  ) =>
    replyRecipients(
      record,
      ownName,
      options?.replyAll ?? true,
      (options?.cc ?? []).map((name) => canonicalName(settings.reserved, name))
    );

  const confirmHandled = Effect.fn("RatKing.confirmHandled")(
    function* confirmHandled(requested: string, did?: string) {
      const relays = (yield* threads.matching(requested)).filter(
        (entry) =>
          entry.relay !== undefined && (did === undefined || entry.did === did)
      );

      if (relays.length > 1) {
        return yield* unclear(requested, relays);
      }

      const [relayedMail] = relays;

      const record =
        relayedMail === undefined
          ? yield* threads.lookup(requested)
          : Option.some(relayedMail);

      const id = Option.match(record, {
        onNone: () => requested,
        onSome: (entry) => entry.id,
      });

      if (Option.isNone(record) || record.value.relay === undefined) {
        const open = relayed.get(id);

        if (open !== undefined && acknowledgments.has(open)) {
          relayed.delete(id);
          yield* consumeAck(open);

          return { acked: true, id } satisfies HandledAck;
        }

        return yield* new AskFailed({
          code: "NoSuchMessage",
          reason: `No relayed message ${id} reached this Pi`,
        });
      }

      const own = yield* awaitSelf;
      const relayName = record.value.relay.name;

      const config = settings.relays.find(
        (relay) => relay.to === own.name && relay.name === relayName
      );

      if (config === undefined) {
        return yield* refused("NotAttempted")(
          "Handled confirmation is available only on the configured EA"
        );
      }

      const target = yield* directory
        .resolve(config.name)
        .pipe(
          Effect.mapError(() => refused("UnknownName")("Relay desk is unknown"))
        );

      if (target.did !== record.value.relay.did) {
        return yield* refused("NotAttempted")(
          "Relay desk DID changed; no confirmation sent"
        );
      }

      const { delivered } = yield* transmit(
        config.name,
        {
          $type: "sh.mschf.ratking.relay#handled",
          did: record.value.did,
          id: realId(record.value),
        },
        { encrypt: record.value.relay.encrypted, kind: "data" },
        () => Effect.void
      );

      yield* threads.answer(id);

      const open = relayed.get(id);

      if (open !== undefined) {
        relayed.delete(id);
        yield* consumeAck(open);
      }

      return delivered;
    }
  );

  const relayRouting = (
    own: Self,
    deliver: Deliver
  ): Effect.Effect<RelayRoute, NotDelivered, Scope.Scope> =>
    Effect.gen(function* routeReader() {
      const config = settings.relays.find(
        (relay) => relay.name === own.name || relay.to === own.name
      );

      if (config === undefined) {
        return {
          message: (inbound: Inbound, settled: boolean) =>
            deliver(inbound, settled),
          record: (inbound: InboundRecord) => deliver(inbound, false),
        } satisfies RelayRoute;
      }

      if (config.to === own.name) {
        return {
          message: (inbound: Inbound, settled: boolean) =>
            deliver(inbound, settled),
          record: (inbound: InboundRecord, local?: Deliver) =>
            Effect.gen(function* staffRecord() {
              const accepted = yield* deliverRelay(config, own.name, inbound, {
                claim: underOwnId,
                deliver: (received, settled) =>
                  Effect.sync(() => {
                    relayed.set(received.id, inbound.id);
                  }).pipe(
                    Effect.andThen(
                      (local ?? deliver)(
                        received,
                        settled,
                        acknowledgeShown(own.name, received, inbound.id)
                      )
                    )
                  ),
                remember: threads.remember,
              });

              if (!accepted) {
                yield* deliver(inbound, false);
              }
            }),
        } satisfies RelayRoute;
      }

      const scope = yield* Effect.scope;

      const file = path.join(
        settings.state,
        "relay",
        `${provisionLabel(own.name)}.json`
      );

      const relay = yield* openRelay(config, {
        inject: (inbound, settled) =>
          underOwnId(inbound).pipe(
            Effect.flatMap((mail) => deliver(mail, settled))
          ),
        load: fs.exists(file).pipe(
          Effect.flatMap((exists) =>
            exists
              ? fs
                  .readFileString(file)
                  .pipe(
                    Effect.flatMap(
                      Schema.decodeEffect(Schema.fromJsonString(RelayJournal))
                    )
                  )
              : Effect.succeed([])
          ),
          Effect.mapError(persistenceError)
        ),
        now: Clock.currentTimeMillis,
        save: (entries) =>
          Schema.encodeEffect(Schema.fromJsonString(RelayJournal))(
            entries
          ).pipe(
            Effect.flatMap((json) => writePrivateJson(file, json)),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.mapError(persistenceError)
          ),
      });

      for (const original of yield* relay.originals) {
        const listed = yield* threads.matching(original.id);

        if (!listed.some((record) => record.did === original.did)) {
          yield* threads.remember(yield* underOwnId(original));
        }
      }

      yield* Ref.set(front, Option.some(relay));
      yield* Effect.addFinalizer(() => Ref.set(front, Option.none()));

      const recoverRelay = Clock.currentTimeMillis.pipe(
        Effect.flatMap(relay.recover)
      );

      yield* recoverRelay;
      yield* recoverRelay.pipe(
        Effect.tapError(() =>
          Effect.logWarning("Rat King relay recovery failed")
        ),
        Effect.ignore,
        Effect.repeat(Schedule.spaced("1 second")),
        Effect.forkIn(scope)
      );

      return {
        message: (inbound, settled, encrypted, redelivered) =>
          Effect.gen(function* routeMessage() {
            if (inbound.noReply === true || inbound.askSummary !== undefined) {
              yield* deliver(inbound, settled);

              return;
            }

            const record = yield* relay.receive(
              inbound,
              settled,
              encrypted,
              yield* Clock.currentTimeMillis,
              redelivered
            );

            if (Option.isSome(record)) {
              const send = transmit(
                config.to,
                record.value,
                { encrypt: encrypted },
                () => Effect.void
              );

              const forward =
                config.mode === "copy"
                  ? send
                  : transferCustody(
                      send,
                      relay.forwarded(inbound),
                      displayAck(inbound.id) ?? Effect.void
                    );

              yield* forward.pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Rat King relay forward failed",
                    error.code
                  ).pipe(Effect.andThen(relay.failed(inbound)))
                ),
                Effect.tapError(() =>
                  Effect.logWarning("Rat King relay fallback journal failed")
                ),
                Effect.ignore,
                Effect.forkIn(scope)
              );
            } else if (
              (yield* relay.transferred(inbound)) ||
              (yield* relay.closed(inbound))
            ) {
              yield* consumeAck(inbound.id);
            }
          }),
        record: (inbound) =>
          Effect.gen(function* routeRecord() {
            const handled = Schema.decodeUnknownOption(RelayHandled)(
              inbound.record
            );

            yield* config.mode === "front" &&
            inbound.verified &&
            inbound.from === config.to &&
            Option.isSome(handled)
              ? relay
                  .handled(handled.value)
                  .pipe(Effect.andThen(consumeAck(inbound.id)))
              : deliver(inbound, false);
          }),
      } satisfies RelayRoute;
    });

  const claimRepliedThread = (record: Received, originalId: string) =>
    Effect.gen(function* claimReply() {
      const legacy = record.relay;

      const source =
        record.threadRouter ??
        (legacy !== undefined &&
        settings.threadRouting?.some((entry) => entry.name === legacy.name) ===
          true
          ? legacy
          : undefined);

      const router =
        source?.name ??
        settings.threadRouting?.find((entry) => entry.name === record.from)
          ?.name;

      if (router === undefined) {
        return;
      }

      yield* transmit(
        router,
        {
          $type: "sh.mschf.ratking.thread#control",
          op: "claim",
          thread: record.thread ?? originalId,
        },
        { encrypt: source?.encrypted ?? settings.encrypt, kind: "data" },
        () => Effect.void
      );
    });

  const threadRoute = (
    own: Self,
    config: ThreadRoutingValue,
    deliver: Deliver,
    fallback: RelayRoute
  ) =>
    Effect.gen(function* routeOwned() {
      const file = path.join(
        settings.state,
        "thread-routing",
        `${provisionLabel(own.name)}.json`
      );

      const router = yield* openThreadRouting(config, {
        deliver: (inbound, settled) =>
          deliver(
            inbound,
            settled,
            acknowledgeShown(
              own.name,
              inbound,
              relayed.get(inbound.id) ?? inbound.id
            )
          ),
        fallback: fallback.message,
        forward: (owner, record, encrypted) =>
          Effect.gen(function* forwardThread() {
            const target = yield* directory
              .resolve(owner.name)
              .pipe(
                Effect.mapError((error) =>
                  refused("UnknownName")(reasonOf(error))
                )
              );

            if (target.did !== owner.did) {
              return yield* refused("UnknownName")(
                "Thread owner identity changed"
              );
            }

            return yield* transmit(
              owner.name,
              record,
              { encrypt: encrypted, kind: "data" },
              () => Effect.void
            ).pipe(Effect.asVoid);
          }),
        load: fs.exists(file).pipe(
          Effect.flatMap((exists) =>
            exists
              ? fs
                  .readFileString(file)
                  .pipe(
                    Effect.flatMap(
                      Schema.decodeEffect(Schema.fromJsonString(ThreadJournal))
                    )
                  )
              : Effect.succeed([])
          ),
          Effect.mapError(persistenceError),
          Effect.catch((error) =>
            Effect.logWarning(
              "Thread owners unavailable; router will wake",
              error.code
            ).pipe(Effect.as([]))
          )
        ),
        save: (entries) =>
          Schema.encodeEffect(Schema.fromJsonString(ThreadJournal))(
            entries
          ).pipe(
            Effect.flatMap((json) => writePrivateJson(file, json)),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.mapError(persistenceError)
          ),
      });

      return {
        message: (
          inbound: Inbound,
          settled: boolean,
          encrypted: boolean,
          redelivered: boolean
        ) =>
          router
            .receive(inbound, settled, encrypted, redelivered)
            .pipe(Effect.asVoid),
        record: (inbound: InboundRecord, local?: Deliver) =>
          Effect.gen(function* routeThreadRecord() {
            const relay = settings.relays.find(
              (entry) => entry.to === own.name
            );

            const original =
              relay === undefined
                ? Option.none<Inbound>()
                : yield* underOwnIds(projectRelay(relay, own.name, inbound));

            if (
              Option.isSome(original) &&
              original.value.sentBy === undefined
            ) {
              relayed.set(original.value.id, inbound.id);
              yield* threads.remember(original.value);

              if (local !== undefined) {
                yield* fallback.record(inbound, local);

                return;
              }

              const passed = yield* router.receive(
                original.value,
                false,
                original.value.relay?.encrypted ?? inbound.encrypted ?? true,
                false,
                () => fallback.record(inbound)
              );

              if (passed && relay?.mode === "front") {
                yield* confirmHandled(
                  original.value.id,
                  original.value.did
                ).pipe(
                  Effect.catch(() =>
                    Effect.logWarning(
                      "Thread custody confirmation failed; using legacy relay delivery"
                    ).pipe(Effect.andThen(fallback.record(inbound)))
                  )
                );
              }

              return;
            }

            const handled = yield* router.control(inbound);

            yield* handled ? consumeAck(inbound.id) : fallback.record(inbound);
          }),
      } satisfies RelayRoute;
    });

  const routing = (
    own: Self,
    deliver: Deliver
  ): Effect.Effect<RelayRoute, NotDelivered, Scope.Scope> =>
    Effect.gen(function* routeThreads() {
      const routers = settings.threadRouting ?? [];
      const config = routers.find((router) => router.name === own.name);
      const fallback = yield* relayRouting(own, deliver);

      const base =
        config === undefined
          ? fallback
          : yield* threadRoute(own, config, deliver, fallback);

      return {
        message: base.message,
        record: (inbound, local) =>
          Effect.gen(function* projectThreadRecord() {
            const projected = yield* underOwnIds(
              projectThread(settings, own.name, inbound)
            );

            if (Option.isNone(projected)) {
              yield* base.record(inbound, local);

              return;
            }

            relayed.set(projected.value.id, inbound.id);
            yield* threads.remember(projected.value);
            yield* (local ?? deliver)(
              projected.value,
              false,
              acknowledgeShown(own.name, projected.value, inbound.id)
            );
          }),
      } satisfies RelayRoute;
    });

  const openJournal = (own: Self, facts?: SessionFacts) => {
    const file = path.join(
      settings.state,
      "asks",
      `${provisionLabel(own.name)}.json`
    );

    const ports: AskPorts<NotDelivered> = {
      exclusive: (transaction) =>
        withLock(
          path.join(settings.state, "locks"),
          `asks-${provisionLabel(own.name)}`,
          transaction
        ).pipe(
          withFiles,
          Effect.catchTag("LockBusy", (busy) =>
            Effect.fail(refused("NotAttempted")(`Ask journal: ${busy.reason}`))
          )
        ),
      load: fs.exists(file).pipe(
        Effect.flatMap((exists) =>
          exists
            ? fs
                .readFileString(file)
                .pipe(
                  Effect.flatMap(
                    Schema.decodeEffect(Schema.fromJsonString(AskJournal))
                  )
                )
            : Effect.succeed([])
        ),
        Effect.mapError((failure) =>
          refused("NotAttempted")(`Ask journal: ${reasonOf(failure)}`)
        )
      ),
      now: Clock.currentTimeMillis,
      save: (entries) =>
        Schema.encodeEffect(Schema.fromJsonString(AskJournal))(entries).pipe(
          Effect.flatMap((json) => writePrivateJson(file, json)),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError((failure) =>
            refused("NotAttempted")(`Ask journal: ${reasonOf(failure)}`)
          )
        ),
    };

    return restoreStep(
      facts,
      "asks.open",
      ports.load.pipe(Effect.map(Option.some)),
      Effect.succeed(Option.none<readonly PendingAskValue[]>())
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            openAsks({
              load: Effect.succeed([]),
              now: ports.now,
              save: ports.save,
            }),
          onSome: (snapshot) => openAsks(ports, snapshot),
        })
      )
    );
  };

  type Prepared = Effect.Success<ReturnType<typeof prepare>>;

  const unreachable = (error: { readonly _tag: string }) =>
    refused("Uncertain")(`Mailbox unreachable: ${reasonOf(error)}`);

  const withClient = <A, E>(
    own: Self,
    peers: readonly PeerDocument[],
    use: (client: Prepared) => Effect.Effect<A, E>
  ) =>
    Effect.gen(function* clientScope() {
      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(own.identity),
        peers,
        serviceDid: settings.serviceDid,
      });

      return yield* use(client);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, http),
      foreground
    );

  const holderOf = (client: Prepared, did: string) =>
    Effect.gen(function* resolveHolder() {
      const found = yield* client.resolveLease(did).pipe(
        Effect.map(Option.some),
        Effect.catchIf(
          (failure) => failure.error === "LeaseNotFound",
          () => Effect.succeed(Option.none<Lease.MainValue>())
        )
      );

      const now = yield* Clock.currentTimeMillis;

      return found.pipe(
        Option.map((lease): LeaseHolder => ({
          expiresAt: lease.expiresAt,
          generation: lease.generation,
          harness: lease.harness.$type.split("#")[1] ?? lease.harness.$type,
          live: Date.parse(lease.expiresAt) > now,
          session: Schema.is(Schema.String)(lease.harness.sessionId)
            ? lease.harness.sessionId
            : UNIDENTIFIED,
        }))
      );
    });

  const waitForClaim = (name: string, reason = heldReason(name)) =>
    Effect.gen(function* awaitClaim() {
      const gate = yield* Deferred.make<boolean>();

      yield* Ref.set(adopting, true);
      yield* Ref.set(claimGate, Option.some(gate));
      yield* setState(ReaderState.SendOnly({ name, reason }));
      yield* Effect.logWarning(
        `Rat King ${name}: ${reason}; use claim to retry now`
      );
      yield* parkUntilClaimOrRetry(gate);
      yield* Ref.set(claimGate, Option.none());
    });

  const awaitGate = (name: string, gatePath: string, sessionId: string) =>
    Effect.gen(function* holdForGate() {
      const reason = `${name}: waiting for the restart gate before claiming the lease`;

      yield* Ref.set(adopting, true);
      yield* setState(ReaderState.SendOnly({ name, reason }));
      yield* Effect.logInfo(`Rat King ${reason}`);
      yield* awaitRestartGate(gatePath, sessionId).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path)
      );
    });

  const awaitSuccession = (name: string, startedAt: number) =>
    Effect.gen(function* awaitParentRelease() {
      const now = yield* Clock.currentTimeMillis;

      if (now - startedAt > SUCCESSION_WINDOW_MS) {
        return yield* waitForClaim(name);
      }

      yield* setState(
        ReaderState.SendOnly({
          name,
          reason: `${name}: waiting for the session this one succeeds to release the lease`,
        })
      );

      return yield* successionRetryDelay.pipe(Effect.flatMap(Effect.sleep));
    });

  const liveRival = Effect.gen(function* resolveRival() {
    const own = yield* Ref.get(established);
    const facts = yield* Ref.get(session);

    if (Option.isNone(own) || Option.isNone(facts)) {
      return Option.none<LeaseHolder>();
    }

    const found = yield* withClient(own.value, [], (client) =>
      holderOf(client, own.value.did)
    ).pipe(Effect.orElseSucceed(() => Option.none<LeaseHolder>()));

    return found.pipe(
      Option.filter((held) => held.live && held.session !== facts.value.session)
    );
  });

  const locate = Effect.fn("RatKing.locate")(function* locate(
    requested: string
  ) {
    const name = canonicalName(settings.reserved, requested);

    if (!Schema.is(AgentName)(name)) {
      return yield* refused("UnknownName")(
        `${requested} is not a valid Rat King name`
      );
    }

    const selection = yield* signerSelection(name).pipe(
      Effect.provideService(Settings, settings),
      Effect.mapError((error) => refused("NoIdentity")(error.reason))
    );

    if (selection.required) {
      const identity = yield* ensureIdentity(name, undefined, true).pipe(
        services,
        Effect.mapError((error) => refused("NoIdentity")(error.reason))
      );

      return {
        did: identity.did,
        held: true,
        name,
        secret: "inherited desk signer grant",
      } satisfies Located;
    }

    const { held, secret } = yield* locateIdentitySecret(name).pipe(
      Effect.provideService(SecretStore, store),
      Effect.mapError((error) => refused("NoIdentity")(error.reason))
    );

    return {
      did: didFor(settings.didTemplate, settings.reserved, name),
      held,
      name,
      secret,
    } satisfies Located;
  });

  const attach = Effect.fn("RatKing.attach")(function* attach(
    requested: string
  ) {
    const name = canonicalName(settings.reserved, requested);

    if (!Schema.is(AgentName)(name)) {
      return yield* refused("UnknownName")(
        `${requested} is not a valid Rat King name`
      );
    }

    const { identity, secret } = yield* attachIdentity(name).pipe(
      services,
      Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
    );

    const own: Self = { did: identity.did, identity, name };
    const journal = yield* openJournal(own);

    yield* Deferred.succeed(asks, journal);
    yield* Ref.set(established, Option.some(own));
    yield* Ref.set(adopting, true);
    yield* Ref.set(attached, true);
    yield* Deferred.succeed(self, own);

    return {
      did: own.did,
      name: own.name,
      secret,
    } satisfies Attached;
  });

  const refuseNameless = Effect.gen(function* nameless() {
    const reason = NAMELESS_REASON;

    yield* setState(ReaderState.Refused({ name: "nameless", reason }));
    yield* Deferred.fail(
      self,
      new NotDelivered({ code: "NoIdentity", reason })
    );
  });

  const loop = Effect.fn("RatKing.run")(function* loop(
    facts: SessionFacts,
    deliver: Deliver,
    startedAt: number
  ) {
    if (facts.nameless === true) {
      return yield* refuseNameless;
    }

    const claimed = yield* supervise(
      Option.none(),
      claimName(facts).pipe(services)
    );

    if (settings.refuse.includes(claimed.name)) {
      const reason = `${claimed.name} is held by another reader (refuse list in the Rat King config); no reader started`;

      yield* setState(ReaderState.Refused({ name: claimed.name, reason }));

      return yield* Deferred.fail(
        self,
        new NotDelivered({ code: "Refused", reason })
      ).pipe(Effect.asVoid);
    }

    const barred =
      facts.reads !== false &&
      blockedByAncestor(
        yield* readHeartbeat(claimed.name),
        facts.ancestors?.() ?? [],
        facts.session,
        facts.alive
      );

    if (facts.reads !== false && !barred) {
      yield* Ref.set(heartbeat, Option.some({ name: claimed.name, startedAt }));
    }

    const own = yield* supervise(
      Option.some(claimed.name),
      Effect.gen(function* establish() {
        yield* setState(ReaderState.Minting({ name: claimed.name }));

        const identity =
          facts.t3Thread === undefined
            ? yield* ensureIdentity(
                claimed.name,
                facts.parent,
                facts.successor === true && facts.succeeds !== undefined
              )
            : yield* threadIdentity(facts.t3Thread, claimed.name, {
                parent: facts.parent,
                requireExisting:
                  facts.successor === true && facts.succeeds !== undefined,
              });

        return {
          did: identity.did,
          identity,
          label: facts.label ?? (() => facts.pane),
          name: claimed.name,
        };
      }).pipe(services)
    );

    const journal = yield* supervise(
      Option.some(own.name),
      openJournal(own, facts)
    );

    yield* supervise(
      Option.some(own.name),
      restoreStep(facts, "threads.open", threads.open(own.name), Effect.void)
    );
    yield* Deferred.succeed(asks, journal);
    yield* Ref.set(established, Option.some(own));
    yield* Deferred.succeed(self, own);
    yield* outboxTicker(own, facts, deliver).pipe(Effect.forkScoped);
    yield* attention.refresh.pipe(
      Deadline.timeout("2 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "Rat King attention unavailable; retained current levers",
          cause
        )
      )
    );

    if (facts.reads === false) {
      yield* Ref.set(adopting, true);

      return yield* setState(
        ReaderState.SendOnly({
          name: own.name,
          reason:
            "Non-interactive Pi: send-only, no reader and no lease. Set RATKING_PRINT_NAME to read a name",
        })
      );
    }

    if (facts.restartGate !== undefined) {
      yield* awaitGate(own.name, facts.restartGate, facts.session);
    }

    if (barred) {
      yield* waitForClaim(own.name);
    }

    const wouldRelay = (inbound: Inbound) =>
      inbound.noReply !== true &&
      inbound.askSummary === undefined &&
      inbound.kind !== "data" &&
      settings.relays.some(
        (relay) =>
          relay.name === own.name &&
          !(inbound.verified && inbound.from === relay.to)
      );

    const handoff =
      (local: boolean, forwarded = false): Deliver =>
      (inbound, settled, ack) =>
        Effect.gen(function* deliverAttention() {
          const levers: Levers = { ...(yield* attention.levers) };
          const owner = facts.owner ?? Option.none<string>();

          if (Option.isSome(owner)) {
            Object.assign(levers, { owner: owner.value });
          }

          const sourceId = relayed.get(inbound.id) ?? inbound.id;
          const canRead = yield* stageDelivery(own.name, inbound, sourceId);

          const names =
            !("record" in inbound) && injects(inbound, settled)
              ? forwardNames(inbound, levers).filter(
                  (name) => name !== own.name && name !== inbound.from
                )
              : [];

          const withheld =
            local &&
            !("record" in inbound) &&
            (names.length > 0 ||
              wouldRelay(inbound) ||
              settings.threadRouting?.some(
                (router) => router.name === own.name
              ) === true);

          const item = withheld
            ? {
                ...inbound,
                body: `Not forwarded: this retry predates startup and ${forwarded ? "went out before" : "may have gone out before"}.\n${inbound.body}`,
              }
            : inbound;

          yield* deliver(
            { ...item, levers },
            settled,
            ack ?? acknowledgeShown(own.name, inbound),
            Option.getOrUndefined(canRead)
          );

          if (!local && !("record" in inbound)) {
            yield* Effect.forEach(
              names,
              (name) =>
                transmit(
                  name,
                  `Forwarded copy from ${senderText({ did: inbound.did, from: inbound.from, verified: inbound.verified })} (original ${inbound.sharedId ?? inbound.id}):\n${letterText(inbound.verified, inbound.body)}`,
                  {
                    copyTo: own.name,
                    encrypt: true,
                    thread: inbound.thread ?? inbound.sharedId ?? inbound.id,
                  },
                  () => Effect.void
                ).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Rat King attention forward failed",
                      error
                    )
                  )
                ),
              { discard: true }
            ).pipe(Effect.forkIn(lifetime));
          }
        });

    const route = yield* supervise(
      Option.some(own.name),
      routing(own, handoff(false))
    );

    const local = handoff(true);

    const journalRelay = settings.relays.some(
      (relay) => relay.name === own.name && relay.mode === "front"
    )
      ? yield* Ref.get(front)
      : Option.none<FrontLoops>();

    const localMessage = Effect.fn("RatKing.localMessage")(
      function* localMessage(inbound: Inbound, settled: boolean) {
        if (Option.isSome(journalRelay)) {
          if (yield* journalRelay.value.closed(inbound)) {
            yield* consumeAck(inbound.id);

            return;
          }

          if (yield* journalRelay.value.transferred(inbound)) {
            yield* handoff(true, true)(inbound, settled);

            return;
          }
        }

        yield* local(inbound, settled);
      }
    );

    yield* journal.nudges.pipe(
      Effect.flatMap((overdue) =>
        Effect.forEach(
          overdue,
          (ask) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                deliver(
                  {
                    body: `🐀 no reply from ${ask.to} · ${ask.id.slice(0, 8)} · ${askAge(ask, now)}\nThe ask remains open; a late reply still arrives.`,
                    cc: false,
                    copy: true,
                    did: ask.did,
                    from: ask.to,
                    id: `no-reply:${ask.id}`,
                    kind: "message",
                    label: Option.none(),
                    noReply: true,
                    replyTo: Option.some(ask.id),
                    summary: Option.none(),
                    verified: true,
                  },
                  false
                )
              )
            ),
          { discard: true }
        )
      ),
      Effect.tapError((error) =>
        Effect.logWarning("Rat King ask nudge failed", error)
      ),
      Effect.ignore,
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped
    );

    const startup = {
      kept: {
        message: localMessage,
        record: (inbound) => route.record(inbound, local),
      } satisfies RelayRoute,
      offered: false,
    };

    const consumeAttempt = boundIntake((budget) =>
      consumeOnce(
        own,
        facts,
        route,
        attention.refresh,
        startedAt,
        budget,
        startup
      )
    );

    const worker = supervise(
      Option.some(own.name),
      consumeAttempt.pipe(
        Effect.andThen(
          Effect.fail(
            new NotDelivered({
              code: "Uncertain",
              reason: "Reader stopped; restarting",
            })
          )
        ),
        Effect.catchIf(
          (failure) =>
            Schema.is(MailboxClientError)(failure) &&
            failure.error === "SuccessorUnproven",
          (failure) =>
            Ref.update(health, (current) => ({
              ...current,
              lastError: Option.some(errorTag(failure)),
              lastReason: Option.some(reasonOf(failure)),
            })).pipe(Effect.andThen(waitForClaim(own.name, reasonOf(failure))))
        ),
        Effect.catchIf(
          (error) =>
            Schema.is(MailboxClientError)(error) &&
            error.error === "LocalReaderBusy",
          () => waitForClaim(own.name)
        ),
        Effect.catchIf(
          (error) =>
            Schema.is(MailboxClientError)(error) && error.error === "LeaseHeld",
          () =>
            Effect.all([Ref.get(heldSince), Clock.currentTimeMillis]).pipe(
              Effect.tap(([since, now]) =>
                Option.isSome(since)
                  ? Effect.void
                  : Ref.set(heldSince, Option.some(now))
              ),
              Effect.map(([since, now]) =>
                Option.match(since, {
                  onNone: () => 0,
                  onSome: (first) => now - first,
                })
              ),
              Effect.flatMap((heldFor) =>
                recoverHeld({
                  heldFor,
                  park:
                    facts.successor === true
                      ? awaitSuccession(own.name, startedAt)
                      : waitForClaim(own.name),
                  resolve: withClient(own, [], (client) =>
                    holderOf(client, own.did)
                  ).pipe(Effect.mapError(unreachable)),
                  retrying: setState(
                    ReaderState.Acquiring({ did: own.did, name: own.name })
                  ),
                  session: facts.session,
                })
              )
            )
        )
      )
    ).pipe(Effect.forever);

    return yield* watchReader(worker, activity, (reason) =>
      setState(
        ReaderState.Retrying({
          attempt: 0,
          name: Option.some(own.name),
          reason,
        })
      )
    );
  });

  const run = (
    facts: SessionFacts,
    deliver: Deliver,
    onInboxDrained?: (drained: boolean) => void,
    onUnopened?: (notice: UnopenedNotice) => void
  ) =>
    Effect.gen(function* start() {
      observeDrain = onInboxDrained;
      observeUnopened = onUnopened;
      ({ shownBy } = facts);
      catchingUp();

      const startedAt = yield* Clock.currentTimeMillis;

      yield* Ref.set(session, Option.some(facts));

      if (facts.disabled === true) {
        return yield* setState(
          ReaderState.SendOnly({
            name: "off",
            reason: "RATKING_NAME=off: no name claim, no reader and no lease",
          })
        );
      }

      if (facts.nameless === true) {
        yield* Ref.set(nameBar, Option.some(NAMELESS_REASON));
      }

      const readers = path.join(settings.state, "readers");
      const probe = yield* ProcessProbe;
      yield* Effect.forEach(
        [
          readers,
          path.join(readers, "retries"),
          path.join(settings.state, "filters"),
        ],
        (folder) => reapPrivateFiles(fs, path, folder, probe)
      ).pipe(Effect.forkScoped);

      yield* loop(facts, deliver, startedAt).pipe(Effect.forkScoped);
      yield* publish.pipe(
        Effect.repeat(Schedule.spaced(HEARTBEAT_EVERY)),
        Effect.forkScoped
      );

      return yield* Effect.addFinalizer(() => retireHeartbeat);
    });

  const readPage = Effect.fn("RatKing.readPage")(function* readPage(
    options: ReadPageOptions
  ) {
    const own = yield* awaitSelf;

    if (options.scope === "history" && options.refreshAsks === true) {
      yield* (yield* Deferred.await(asks)).reload;
    }

    return yield* withClient(
      own,
      peersOf(yield* directory.documents),
      (client) =>
        Effect.gen(function* readMailboxPage(): Effect.fn.Return<
          ReadPage,
          MailboxClientError | NotDelivered
        > {
          const messages: Peeked[] = [];

          const unreadable: Unreadable[] = [];

          const add = Effect.fnUntraced(function* add(
            event: Pick<Defs.MessageEventValue, "envelope" | "receipt" | "seq">
          ) {
            const opened = yield* openPeeked(own, client, event);

            if (Result.isSuccess(opened)) {
              messages.push(opened.success);
            } else {
              unreadable.push(opened.failure);
            }
          });

          if (options.scope === "unread") {
            const afterSeq = Option.getOrElse(
              yield* readCursor(own.name),
              () => 0
            );

            const page = yield* client.mailbox.list({ afterSeq, limit: 100 });

            for (const event of currentMail(page.events)) {
              if (
                unsettled(event) &&
                event.envelope.aad.messageId === options.id
              ) {
                yield* add(event);
              }
            }

            return { messages, unreadable };
          }

          const { beforeSeq } = options;
          const { did, id } = refParts(options.id);

          const params = yield* Schema.decodeUnknownEffect(InboxPage.Params)({
            limit: 100,
            recipientDid: own.did,
            ...(beforeSeq === undefined ? undefined : { beforeSeq }),
            ...(beforeSeq === undefined && isMessageId(id)
              ? { id }
              : undefined),
          }).pipe(
            Effect.mapError(() =>
              refused("NotAttempted")("Invalid inbox page query")
            )
          );

          const page = yield* Transport.use((transport) =>
            listPage(transport, params)
          ).pipe(
            Effect.provide(
              transportLayer(
                settings.endpoint,
                `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
                own.identity
              )
            ),
            Effect.provideService(HttpClient.HttpClient, http)
          );

          for (const row of page.messages ?? []) {
            const { messageId, senderDid } = row.envelope.aad;

            if (
              did === undefined
                ? messageId.startsWith(id)
                : messageId === id && senderDid === did
            ) {
              yield* add({ ...row, seq: row.admissionSeq });
            }
          }

          return {
            ...(page.matchedId === undefined
              ? undefined
              : { matchedId: page.matchedId }),
            ...(page.nextBeforeSeq === undefined
              ? undefined
              : { nextBeforeSeq: page.nextBeforeSeq }),
            messages,
            unreadable,
          };
        })
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(NotDelivered)(error) ? error : unreachable(error)
      )
    );
  });

  const senderPage = (id: string) =>
    readPage({ id, scope: "history" }).pipe(Effect.timeout(WHOSE_ID_MS));

  const askMailbox = (id: string) =>
    senderPage(id).pipe(Effect.map(sendersIn), Effect.option);

  const onlySender = (id: string, saved: ReceivedMail) =>
    realId(saved.received) === id && isMessageId(id)
      ? senderPage(id).pipe(
          Effect.map((page) =>
            [...sendersIn(page)].some((did) => did !== saved.received.did)
              ? Option.none<ReceivedMail>()
              : Option.some(saved)
          ),
          Effect.orElseSucceed(() => Option.some(saved))
        )
      : Effect.succeedSome(saved);

  const fromPerson = (records: readonly Received[], person: string) =>
    Effect.gen(function* findPerson() {
      const wanted = canonicalName(settings.reserved, person);
      const found: Received[] = [];

      for (const record of records) {
        const sender = yield* senderOf(record);

        const names = new Set([
          Option.getOrUndefined(sender),
          record.did,
          record.relay?.name,
          record.relay?.did,
          record.threadRouter?.name,
          record.threadRouter?.did,
        ]);

        if (names.has(wanted) || names.has(person)) {
          found.push(record);
        }
      }

      return found.length === 1 ? found[0] : undefined;
    });

  const meantBySender = Effect.fn("RatKing.meantBySender")(
    function* meantBySender(id: string, did: string) {
      const ref = localId(id, did);
      const [listed] = yield* threads.matching(ref);

      if (listed !== undefined) {
        return asRecord(listed);
      }

      yield* askMailbox(id);

      const [found] = yield* threads.matching(ref);

      return found === undefined
        ? yield* new AskFailed({
            code: "NoSuchMessage",
            reason: `Could not find message ${id} from ${did} in this mailbox. Nothing was sent`,
          })
        : asRecord(found);
    }
  );

  const sentTo = (dids: Iterable<string>, person: string) =>
    Effect.gen(function* findSender() {
      const wanted = canonicalName(settings.reserved, person);

      for (const did of dids) {
        if (
          did === person ||
          Option.contains(yield* directory.nameOf(did), wanted)
        ) {
          return true;
        }
      }

      return false;
    });

  const meantByName = Effect.fn("RatKing.meantByName")(function* meantByName(
    ref: string,
    to: string,
    forwarded: boolean
  ) {
    const asked = yield* askMailbox(ref);
    const found = yield* threads.matching(ref);
    const record = yield* fromPerson(found, to);

    if (record !== undefined) {
      return asRecord(record);
    }

    const senders = Option.getOrElse(asked, () => new Set<string>());

    if (forwarded || (yield* sentTo(senders, to))) {
      return { id: ref, stored: Option.none<Received>() };
    }

    if (Option.isNone(asked)) {
      return yield* refused("NotAttempted")(
        `Could not check whether ${to} used id ${ref}. Nothing was sent`
      );
    }

    const [only, ...others] = found;

    return only !== undefined &&
      others.length === 0 &&
      [...senders].every((did) => did === only.did)
      ? asRecord(only)
      : yield* unclear(ref, found, senders);
  });

  const onlyClear = Effect.fn("RatKing.onlyClear")(function* onlyClear(
    ref: string,
    senders: ReadonlySet<string>
  ) {
    const found = yield* threads.matching(ref);
    const { forwarded } = yield* threads.dropped(ref);
    const [only, ...others] = found;

    return only !== undefined &&
      others.length === 0 &&
      only.sharedId === undefined &&
      [...senders].every((did) => did === only.did) &&
      !forwarded &&
      !(yield* askedByUs(ref))
      ? asRecord(only)
      : yield* unclear(ref, found, senders);
  });

  const onlyAsked = Effect.fn("RatKing.onlyAsked")(function* onlyAsked(
    ref: string
  ) {
    const asked = yield* askMailbox(ref);

    return Option.isNone(asked)
      ? yield* refused("NotAttempted")(
          `Could not check who else used id ${ref}. Name the person with to. Nothing was sent`
        )
      : yield* onlyClear(ref, asked.value);
  });

  const lookedUp = Effect.fn("RatKing.lookedUp")(function* lookedUp(
    ref: string
  ) {
    const wanted: string = ref;

    if (!isMessageId(ref)) {
      return yield* new AskFailed({
        code: "NoSuchMessage",
        reason: `${wanted} is not a full message id; reply needs the full id. Nothing was sent`,
      });
    }

    const asked = yield* askMailbox(ref);

    if (Option.isNone(asked)) {
      return yield* refused("NotAttempted")(
        `Could not ask the mailbox for message ${ref}. Nothing was sent. Try again, or pass to with the asker's name`
      );
    }

    if (asked.value.size === 0) {
      return { id: ref, stored: Option.none<Received>() };
    }

    if ((yield* threads.matching(ref)).length === 0) {
      return yield* refused("NotAttempted")(
        `Message ${ref} is in this mailbox but could not be verified. Nothing was sent`
      );
    }

    return yield* onlyClear(ref, asked.value);
  });

  const meant = Effect.fn("RatKing.meantMessage")(function* meant(
    ref: string,
    to?: string
  ) {
    const { did, id } = refParts(ref);

    if (did !== undefined) {
      return yield* meantBySender(id, did);
    }

    const records = yield* threads.matching(ref);
    const [first, ...others] = records;

    if (first === undefined) {
      const stored = yield* threads.lookup(ref);

      return Option.isSome(stored) || to !== undefined
        ? { id: ref, stored }
        : yield* lookedUp(ref);
    }

    const dropped = yield* threads.dropped(ref);
    const hidden = dropped.forwarded || (yield* askedByUs(ref));
    const elsewhere = records.every(({ sharedId }) => sharedId !== undefined);

    if (others.length === 0 && !hidden && !elsewhere && !dropped.direct) {
      return asRecord(first);
    }

    if (to !== undefined) {
      const record = yield* fromPerson(records, to);

      if (record !== undefined) {
        return asRecord(record);
      }

      return hidden || elsewhere || dropped.direct
        ? yield* meantByName(
            ref,
            to,
            hidden || (elsewhere && (yield* shownFrom(ref, to)))
          )
        : yield* unclear(ref, records);
    }

    if (hidden || (others.length > 0 && !elsewhere)) {
      return yield* unclear(ref, records);
    }

    return yield* onlyAsked(ref);
  });

  const chosen = Effect.fn("RatKing.chosenMessage")(function* chosen(
    requested: string,
    options?: {
      readonly senderDid?: string | undefined;
      readonly to?: string | undefined;
    }
  ) {
    const { id, stored } = yield* options?.senderDid === undefined
      ? meant(requested, options?.to)
      : meantBySender(requested, options.senderDid);

    const record = Option.orElse(stored, () =>
      Option.map(Option.fromNullishOr(options?.to), (asker) =>
        recalled(id, asker)
      )
    );

    return Option.isNone(record)
      ? yield* new AskFailed({
          code: "NoSuchMessage",
          reason: `Message ${id} is not in this mailbox. Check the id, pass to with the asker's name to answer it as a thread, or use send`,
        })
      : { id, record, stored };
  });

  const admitted = Effect.fn("RatKing.admitted")(function* admitted(
    id: string
  ) {
    const own = yield* awaitSelf;

    const wanted: string = id;

    if (!isMessageId(id)) {
      return yield* refused("NotAttempted")(
        `${wanted} is not a full message ID; export needs the exact ID`
      );
    }

    const params = yield* Schema.decodeUnknownEffect(InboxPage.Params)({
      id,
      recipientDid: own.did,
    }).pipe(
      Effect.mapError(() => refused("NotAttempted")("Invalid inbox page query"))
    );

    const page = yield* Transport.use((transport) =>
      listPage(transport, params)
    ).pipe(
      Effect.provide(
        transportLayer(
          settings.endpoint,
          `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
          own.identity
        )
      ),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError(unreachable),
      foreground
    );

    return (page.messages ?? []).filter(
      (row) => row.envelope.aad.messageId === id
    );
  });

  const peerDocument = Effect.fn("RatKing.peerDocument")(function* peerDocument(
    did: string
  ) {
    const own = yield* awaitSelf;

    return yield* withClient(
      own,
      peersOf(yield* directory.documents),
      (client) => client.refresh(did)
    ).pipe(
      Effect.mapError((error) =>
        refused("NotAttempted")(
          `No verifiable DID document for ${did}: ${reasonOf(error)}`
        )
      )
    );
  });

  const unsettledPage = Effect.fn("RatKing.unsettledPage")(
    function* unsettledPage(
      own: Self,
      client: Prepared,
      afterSeq?: number,
      held?: LeaseFence
    ): Effect.fn.Return<Batch, MailboxClientError> {
      const log =
        afterSeq === undefined
          ? undefined
          : yield* client.mailbox.poll(afterSeq);

      const waiting = yield* waitingBatch(own, held);

      if (waiting === null) {
        const fallback = log ?? (yield* client.mailbox.poll(0));

        if (fallback.hasMore === true) {
          return yield* new MailboxClientError({
            reason:
              "This mailbox cannot check later receipts. Waiting mail is unknown; try again after the mailbox is updated.",
          });
        }

        return {
          ...fallback,
          events: currentMail(fallback.events)
            .filter(unsettled)
            .map((event) => ({
              ...event,
              $type: "sh.mschf.ratking.defs#messageEvent" as const,
            })),
        };
      }

      if (log === undefined) {
        return waiting;
      }

      if (waiting.throughSeq < log.throughSeq) {
        return yield* new MailboxClientError({
          reason:
            "The mailbox moved backwards while checking waiting mail. Try again.",
        });
      }

      const open = new Map(
        currentMail(waiting.events).map((event) => [
          receiptKey(event.receipt),
          event,
        ])
      );

      return {
        ...log,
        events: currentMail(log.events).flatMap((event) => {
          const current = open.get(receiptKey(event.receipt));

          return current === undefined
            ? []
            : [
                {
                  ...current,
                  $type: "sh.mschf.ratking.defs#messageEvent" as const,
                  seq: event.seq,
                },
              ];
        }),
      };
    }
  );

  const peek = Effect.fn("RatKing.peek")(function* peek(options?: PeekOptions) {
    const own = yield* awaitSelf;

    if (options?.refreshAsks === true) {
      yield* (yield* Deferred.await(asks)).reload;
    }

    return yield* withClient(
      own,
      peersOf(yield* directory.documents),
      (client) =>
        Effect.gen(function* listInbox() {
          const batch =
            options?.all === true
              ? yield* client.mailbox.poll(options.afterSeq ?? 0)
              : yield* unsettledPage(own, client, options?.afterSeq);

          const messages: Peeked[] = [];
          const unreadable: Unreadable[] = [];

          for (const event of currentMail(batch.events)) {
            if (options?.all !== true && !unsettled(event)) {
              continue;
            }

            const opened = yield* openPeeked(own, client, event);

            if (Result.isSuccess(opened)) {
              messages.push(opened.success);
            } else {
              unreadable.push(opened.failure);
            }
          }

          const result: Peek = {
            messages,
            throughSeq: batch.throughSeq,
            unreadable,
          };

          if (batch.hasMore === true) {
            Object.assign(result, { hasMore: true });
          }

          return result;
        })
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(NotDelivered)(error) ? error : unreachable(error)
      )
    );
  });

  const sentBySelf = Effect.fn("RatKing.sentBySelf")(function* sentBySelf(
    id: string
  ) {
    if (!isMessageId(id)) {
      return false;
    }

    const own = yield* awaitSelf;

    return yield* fs.readFileString(sentIdFile(own, id)).pipe(
      Effect.map((stored) => stored === JSON.stringify(own.did)),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(false)
      ),
      Effect.mapError(() =>
        refused("NotAttempted")("Could not read T3 sent-mail index")
      )
    );
  });

  const holder = Effect.gen(function* currentHolder() {
    const own = yield* awaitSelf;

    return yield* withClient(own, [], (client) => holderOf(client, own.did));
  }).pipe(
    Effect.mapError((failure) =>
      Schema.is(NotDelivered)(failure) ? failure : unreachable(failure)
    )
  );

  const follow = Effect.fn("RatKing.follow")(
    function* follow(deliver: HeldDelivery, options: FollowOptions) {
      const own = yield* awaitSelf;

      ({ shownBy } = options);

      if (
        settings.refuse.includes(own.name) ||
        settings.relays.some(
          (relay) => relay.name === own.name || relay.to === own.name
        )
      ) {
        return yield* refused("NotAttempted")(
          "This name is reserved for another reader by local policy"
        );
      }

      const checkpoint = path.join(
        settings.state,
        "citizen-cursors",
        `${provisionLabel(own.name)}.json`
      );

      const relay = options.reader === "t3-relay";

      const saved = relay
        ? (options.afterSeq ?? 0)
        : yield* fs.readFileString(checkpoint).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(Schema.fromJsonString(Cursor))
            ),
            Effect.map(({ afterSeq }) => afterSeq),
            Effect.orElseSucceed(() => 0)
          );

      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(own.identity),
        peers: peersOf(yield* directory.documents),
        serviceDid: settings.serviceDid,
      });

      const unverifiedDelivery = (
        event: Defs.MessageEventValue,
        meta: MessageMeta,
        invalidSignature: boolean
      ) =>
        Effect.gen(function* deliverUnverified() {
          const { message } = event.receipt;

          const claimed = yield* threads.claim(
            message.messageId,
            message.senderDid,
            true
          );

          const item: Peeked = {
            encrypted: true,
            received: {
              body: "",
              cc: false,
              did: message.senderDid,
              from: message.senderDid,
              ...claimed,
              kind: "message",
              label: Option.none(),
              replyTo: Option.none(),
              summary: Option.none(),
              verified: false,
            },
            redelivered: meta.redelivered,
            seq: meta.seq,
            state: meta.redelivered ? "delivered" : "accepted",
          };

          if (invalidSignature) {
            Object.assign(item, { invalidSignature: true });
          }

          return yield* deliver(
            item,
            meta.ackOutcome.pipe(
              Effect.mapError(unreachable),
              Effect.flatMap((outcome) =>
                outcome === "delegated"
                  ? refused("NotAttempted")(
                      "Delegated mail cannot be acknowledged by this reader"
                    )
                  : Effect.void
              )
            )
          ).pipe(
            Effect.mapError(
              (failure) => new MailboxClientError({ reason: failure.reason })
            )
          );
        });

      const rejection: Pick<
        ConsumeOptions,
        "onInvalidSignature" | "onUnverified"
      > = {};

      if (relay) {
        Object.assign(rejection, {
          onInvalidSignature: (event, meta) =>
            unverifiedDelivery(event, meta, true),
          onUnverified: (event, meta) => unverifiedDelivery(event, meta, false),
        } satisfies typeof rejection);
      }

      const setAside = setUnopenedAside({
        dir: quarantineDir(own.name),
        name: own.name,
        recovery: client,
        rejects: ({ error }) =>
          relay &&
          (error === "InvalidSignature" ||
            error === "UnknownSender" ||
            error === "UnsignedMessage"),
      });

      return yield* client.consume(
        (message, meta) =>
          Effect.gen(function* followDelivery() {
            const item: Peeked = {
              encrypted: message.encrypted ?? true,
              received: yield* classify(own, message),
              redelivered: meta.redelivered,
              seq: meta.seq,
              state: meta.redelivered ? "delivered" : "accepted",
            };

            yield* deliver(
              item,
              meta.ackOutcome.pipe(
                Effect.mapError(unreachable),
                Effect.flatMap((outcome) => {
                  if (outcome === "delegated") {
                    return refused("NotAttempted")(
                      "Delegated mail cannot be acknowledged by this reader"
                    );
                  }

                  if (relay) {
                    return Effect.void;
                  }

                  return writePrivateJson(
                    checkpoint,
                    JSON.stringify({ afterSeq: meta.seq })
                  ).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                    Effect.tapError(() =>
                      Effect.logWarning(
                        "Rat King citizen cursor not written; settled mail will be skipped on replay"
                      )
                    ),
                    Effect.ignore
                  );
                })
              )
            );
          }),
        {
          ackOnReturn: false,
          acquireLog: options.acquireLog,
          afterSeq: saved,
          failOnHeld: true,
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#other",
            kind: relay ? "ratking-t3-relay" : "ratking-mcp",
            sessionId: options.session,
          },
          idlePollInterval: "30 seconds",
          leaseName: own.name,
          onDrained: () => options.ready,
          onRetry: () => options.retrying,
          renders: relay ? [...RENDERS, T3_RELAY_RENDER] : RENDERS,
          renewalPolicy: relay ? "backoff" : undefined,
          retryRelease: true,
          unopenable: (event, error, offerAgain) =>
            setAside(event, error, offerAgain).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path)
            ),
          ...rejection,
        }
      );
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.catchTag("MailboxClientError", unreachable)
      )
  );

  const t3ProbeReader = Effect.fn("RatKing.t3ProbeReader")(
    function* t3ProbeReader(
      probeSession: string,
      ready: (reader: T3ProbeReader) => Effect.Effect<void>
    ) {
      const own = yield* awaitSelf;

      if (
        settings.refuse.includes(own.name) ||
        settings.relays.some(
          (relay) => relay.name === own.name || relay.to === own.name
        )
      ) {
        return yield* refused("NotAttempted")(
          "Name reserved for another reader"
        );
      }

      const client = yield* prepare({
        endpoint: settings.endpoint,
        own: yield* ownIdentity(own.identity),
        peers: peersOf(yield* directory.documents),
        serviceDid: settings.serviceDid,
      });

      return yield* client.consume(
        () => Effect.die("Probe reader cannot receive mail"),
        {
          failOnHeld: true,
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#other",
            kind: "ratking-t3-relay",
            sessionId: probeSession,
          },
          leaseName: own.name,
          leaseOnly: true,
          onLease: (held) =>
            ready({
              lease: Effect.gen(function* probeLease() {
                const actual = yield* client
                  .resolveLease(own.did)
                  .pipe(Effect.mapError(unreachable));

                const now = yield* Clock.currentTimeMillis;

                if (
                  actual.leaseId !== held.leaseId ||
                  actual.generation !== held.generation ||
                  actual.harness.sessionId !== probeSession ||
                  !(Date.parse(actual.expiresAt) > now)
                ) {
                  return yield* refused("NotAttempted")(
                    "Probe reader no longer holds the lease"
                  );
                }

                return {
                  expiresAt: actual.expiresAt,
                  generation: actual.generation,
                };
              }),
              specimen: Effect.gen(function* probeSpecimen() {
                const signed = yield* client.seal(
                  own.did,
                  (id) =>
                    Schema.encodeSync(PayloadJson)({
                      body: `${T3_PROBE_MARKER}${id}`,
                      cc: [],
                      from: own.name,
                      kind: "message",
                      thread: id,
                      to: own.name,
                    }),
                  { encrypt: false }
                );

                const opened = yield* client.open(signed).pipe(
                  Effect.catchIf(
                    (error) => error.error === "UnknownSigningKey",
                    () =>
                      client
                        .refresh(own.did)
                        .pipe(Effect.andThen(client.open(signed)))
                  )
                );

                const { inbound } = yield* inboundOf(own, opened);

                if (
                  inbound.body !==
                    `${T3_PROBE_MARKER}${signed.aad.messageId}` ||
                  inbound.from !== own.name
                ) {
                  return yield* refused("NotAttempted")(
                    "Probe specimen binding was not preserved"
                  );
                }

                return inbound;
              }).pipe(
                Effect.mapError((error) =>
                  Schema.is(NotDelivered)(error) ? error : unreachable(error)
                )
              ),
            }),
          renders: ["ratking:t3-relay-probe"],
        }
      );
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.catchTag("MailboxClientError", unreachable)
      )
  );

  const hold = Effect.fn("RatKing.hold")(function* hold(
    deliver: HeldDelivery,
    options: HoldOptions
  ) {
    const own = yield* awaitSelf;

    if (
      settings.relays.some(
        (relay) => relay.name === own.name || relay.to === own.name
      )
    ) {
      return yield* refused("NotAttempted")(
        `${own.name} is a relay name; its Pi reader owns consumption`
      );
    }

    return yield* withClient(
      own,
      peersOf(yield* directory.documents),
      (client) =>
        Effect.gen(function* holding() {
          const now = yield* Clock.currentTimeMillis;

          const harness = {
            $type: "sh.mschf.ratking.runtime.lease#other",
            kind: "ratking-cli",
            sessionId: options.session,
          } as const;

          const taken = yield* client.mailbox.lease
            .acquire({
              did: own.did,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
              harness,
              renders: RENDERS,
            })
            .pipe(
              Effect.catchIf(
                (failure) => failure.error === "LeaseHeld",
                (failure) =>
                  holderOf(client, own.did).pipe(
                    Effect.flatMap((found) =>
                      Effect.fail(
                        new LeaseHeld({
                          expiresAt: Option.match(found, {
                            onNone: () => "unknown",
                            onSome: (value) => value.expiresAt,
                          }),
                          harness: Option.match(found, {
                            onNone: () => "unknown",
                            onSome: (value) => value.harness,
                          }),
                          holder: Option.match(found, {
                            onNone: () => "unknown",
                            onSome: (value) => value.session,
                          }),
                          name: own.name,
                          reason: failure.reason,
                        })
                      )
                    )
                  )
              )
            );

          const held: LeaseFence = {
            did: own.did,
            generation: taken.generation,
            leaseId: taken.leaseId,
          };

          const release = client.mailbox.lease
            .release(held)
            .pipe(
              Effect.interruptible,
              Deadline.timeout(Deadline.LEASE_MS),
              Effect.provideService(
                Deadline.Deadline,
                Number.POSITIVE_INFINITY
              ),
              Effect.ignore
            );

          const page = yield* unsettledPage(
            own,
            client,
            options.afterSeq,
            held
          ).pipe(Effect.onError(() => release));

          const { manual } = options;
          let shown = 0;

          const batch =
            manual === undefined
              ? page
              : {
                  ...page,
                  events: page.events.filter((event) => {
                    if (
                      Schema.is(Defs.MessageEvent)(event) &&
                      event.receipt.delegatedTo !== undefined
                    ) {
                      manual.skipped("delegated");

                      return false;
                    }

                    return true;
                  }),
                };

          const backlog = new Set<string>(
            currentMail(batch.events)
              .filter(unsettled)
              .map(({ receipt }) =>
                mailKey(receipt.message.senderDid, receipt.message.messageId)
              )
          );

          if (backlog.size === 0) {
            return yield* release;
          }

          const done = yield* Deferred.make<boolean>();

          const settle = (did: string, id: string) =>
            Effect.suspend(() => {
              backlog.delete(mailKey(did, id));

              if (manual !== undefined && shown === 20) {
                manual.remaining(backlog.size);

                return Deferred.succeed(done, true).pipe(
                  Effect.andThen(Effect.never)
                );
              }

              return backlog.size === 0
                ? Deferred.succeed(done, true)
                : Effect.void;
            });

          const consuming = client.consume(
            (message, meta) =>
              Effect.gen(function* showHeld() {
                const entry: Peeked = {
                  encrypted: message.encrypted ?? true,
                  received: yield* classify(own, message),
                  redelivered: meta.redelivered,
                  seq: meta.seq,
                  state: meta.redelivered ? "delivered" : "accepted",
                };

                yield* deliver(
                  entry,
                  meta.ackOutcome.pipe(
                    Effect.mapError(unreachable),
                    Effect.flatMap((outcome) =>
                      Match.value(outcome).pipe(
                        Match.when("acked", () => {
                          options.manual?.acknowledged();

                          return cacheDelivery(own.name, {
                            encrypted: message.encrypted ?? true,
                            received: entry.received,
                            redelivered: meta.redelivered,
                            seq: meta.seq,
                          });
                        }),
                        Match.when("expired", () =>
                          Effect.fail(
                            refused("NotAttempted")(
                              "Mailbox expired the displayed message"
                            )
                          )
                        ),
                        Match.orElse(() => Effect.void)
                      )
                    )
                  )
                );
                shown += 1;
                yield* settle(message.senderDid, message.tid);
              }),
            {
              ackOnReturn: false,
              harness,
              heldBatch: batch,
              onSkip: ({ messageId, senderDid, reason }) => {
                manual?.skipped(reason);

                return settle(senderDid, messageId);
              },
              renders: RENDERS,
              resume: held,
              unopenable: (event, error) =>
                recover(quarantineDir(own.name), client)(event, error).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path)
                ),
            }
          );

          return yield* Effect.raceFirst(consuming, Deferred.await(done)).pipe(
            Effect.ensuring(release)
          );
        })
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(NotDelivered)(error) || Schema.is(LeaseHeld)(error)
          ? error
          : unreachable(error)
      )
    );
  });

  const change = (input: AttentionChange) =>
    attention
      .change(input)
      .pipe(
        Effect.mapError((failure) =>
          Schema.is(NotDelivered)(failure) ? failure : unreachable(failure)
        )
      );

  const editPrefs = <E>(
    edit: (current: Prefs.MainValue) => Effect.Effect<Prefs.MainValue, E>
  ) =>
    attention
      .editPrefs(edit)
      .pipe(
        Effect.mapError((failure) =>
          Schema.is(MailboxClientError)(failure)
            ? unreachable(failure)
            : failure
        )
      );

  const levers = Effect.gen(function* currentLevers() {
    yield* attention.refresh;

    const current = yield* attention.levers;

    if (current.prefs === undefined || current.status === undefined) {
      return yield* refused("Uncertain")(
        "Attention levers did not load from the mailbox"
      );
    }

    return {
      enabled: settings.attentionLevers === true,
      prefs: current.prefs,
      status: current.status,
    } satisfies AttentionSnapshot;
  }).pipe(
    Effect.mapError((failure) =>
      Schema.is(NotDelivered)(failure) ? failure : unreachable(failure)
    )
  );

  const statusOf = Effect.fn("RatKing.statusOf")(function* statusOf(
    requested: string
  ) {
    const own = yield* awaitSelf;
    const name = canonicalName(settings.reserved, requested);

    if (!Schema.is(AgentName)(name)) {
      return yield* refused("UnknownName")(
        `${requested} is not a valid Rat King name`
      );
    }

    const did = didFor(settings.didTemplate, settings.reserved, name);

    return yield* withClient(own, [], (client) =>
      client.mailbox.getStatus(did)
    ).pipe(
      Effect.mapError((failure) =>
        Schema.is(NotDelivered)(failure) ? failure : unreachable(failure)
      )
    );
  });

  const awaitReader = currentReader.pipe(
    Effect.flatMap((reader) =>
      ReaderState.$is("Live")(reader) || ReaderState.$is("Retrying")(reader)
        ? Effect.void
        : Effect.fail(
            new AskFailed({
              code: "NoReader",
              reason: ReaderState.$is("SendOnly")(reader)
                ? `${reader.reason}; nothing sent`
                : "This Pi's Rat King reader holds no lease, so a reply could not reach it; nothing sent",
            })
          )
    ),
    Effect.retry(
      Schedule.spaced("250 millis").pipe(
        Schedule.upTo({ duration: "30 seconds" }),
        Schedule.while(
          ({ input }: { readonly input: AskFailed }) =>
            !input.reason.startsWith("Non-interactive")
        )
      )
    )
  );

  const awaitLive = Effect.gen(function* checkReader() {
    if (yield* Ref.get(attached)) {
      return;
    }

    yield* awaitReader;
  });

  const copyOut = (delivered: Delivered, sent: Sent) => {
    const config = settings.relays.find((relay) => relay.name === sent.from);

    if (!copiesOutbound(config, sent.from, [sent.to, ...sent.cc])) {
      return Effect.void;
    }

    const record: RelayOutboundValue = {
      $type: "sh.mschf.ratking.relay#outbound",
      body: sent.body,
      cc: sent.cc,
      encrypted: sent.encrypted,
      id: delivered.id,
      kind: sent.kind,
      replyTo: sent.replyTo,
      summary: sent.summary,
      thread: sent.thread,
      to: sent.to,
    };

    return transmit(
      config.to,
      record,
      { encrypt: sent.encrypted, kind: "data" },
      () => Effect.void
    ).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Rat King outbound copy failed", failure.code)
      ),
      Effect.ignore,
      Effect.forkIn(lifetime),
      Effect.asVoid
    );
  };

  const closeLoops = (
    sent: Sent,
    original?: { readonly did: string; readonly id: string }
  ) =>
    Ref.get(front).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (relay) =>
            (original === undefined
              ? Effect.void
              : relay.handled(original)
            ).pipe(Effect.andThen(relay.answered([sent.to, ...sent.cc]))),
        })
      ),
      Effect.tapError((failure) =>
        Effect.logWarning("Rat King relay handled journal failed", failure.code)
      ),
      Effect.ignore
    );

  const unlessBarred = Ref.get(nameBar).pipe(
    Effect.flatMap((reason) =>
      Option.isSome(reason)
        ? Effect.fail(refused("NoIdentity")(reason.value))
        : Effect.void
    )
  );

  const ratking = RatKing.of({
    ask: Effect.fn("RatKing.ask")(function* ask(to, body, timeout, options) {
      yield* guardSecret("ask", to, body, options);

      const bound = Duration.millis(
        Math.min(
          600_000,
          Math.max(
            1,
            Duration.toMillis(Duration.fromInputUnsafe(timeout ?? "10 minutes"))
          )
        )
      );

      let receipt: Delivered | undefined;

      return yield* Effect.gen(function* askWithinBudget() {
        yield* unlessBarred;

        if (options?.quiet === true) {
          return yield* quietAsk();
        }

        if (!(yield* Ref.get(attached))) {
          yield* reportPhase(options, SendPhase.Reader());
        }

        yield* awaitLive;

        const pending = yield* Ref.make(Option.none<string>());
        const journal = yield* Deferred.await(asks);

        return yield* Effect.gen(function* askAndWait() {
          const { delivered, extra, sent } = yield* transmitQueued(
            to,
            body,
            { queue: true, ...options, kind: "ask" },
            (id, did) =>
              Effect.gen(function* registerAsk() {
                const entry: PendingAskValue = {
                  did,
                  id,
                  sentAt: yield* Clock.currentTimeMillis,
                  state: "pending",
                  summary: oneLineSummary(options?.summary ?? body),
                  to: canonicalName(settings.reserved, to),
                };

                if (options?.dueBy !== undefined) {
                  Object.assign(entry, { dueBy: options.dueBy });
                }

                yield* journal.record(entry);
                yield* Ref.set(pending, Option.some(id));

                if (options?.wait !== true) {
                  return Option.none<Deferred.Deferred<Reply>>();
                }

                return Option.some(yield* threads.wait(id, did));
              })
          );

          receipt = delivered;
          yield* observed("delivery", options?.onDelivered);

          yield* copyOut(delivered, sent);
          yield* closeLoops(sent);

          if (Option.isNone(extra)) {
            return { delivered };
          }

          yield* reportPhase(
            options,
            SendPhase.AwaitingReply({ from: delivered.to })
          );

          const reply = yield* Deferred.await(extra.value).pipe(
            Deadline.timeoutOrElse({
              duration: bound,
              orElse: () =>
                Effect.fail(
                  new AskFailed({
                    code: "NoReply",
                    reason: `No reply from ${delivered.to} to ${delivered.id} within ${Duration.format(Duration.fromInputUnsafe(bound))}. The ask was delivered; a late answer arrives as a normal message.${delivered.presence === undefined ? "" : ` ${delivered.presence}`}`,
                  })
                ),
            })
          );

          return { delivered, reply };
        }).pipe(
          Effect.tapError((failure) => {
            if (
              !Schema.is(NotDelivered)(failure) ||
              failure.code === "Partial" ||
              failure.code === "Uncertain"
            ) {
              return Effect.void;
            }

            return Ref.get(pending).pipe(
              Effect.flatMap((id) =>
                Option.match(id, {
                  onNone: () => Effect.void,
                  onSome: (value) =>
                    journal.ack(value).pipe(
                      Effect.tapError((error) =>
                        Effect.logWarning(
                          "Rat King rejected ask not closed",
                          error
                        )
                      ),
                      Effect.ignore
                    ),
                })
              )
            );
          }),
          Effect.ensuring(
            Ref.get(pending).pipe(
              Effect.flatMap((id) =>
                Option.match(id, {
                  onNone: () => Effect.void,
                  onSome: threads.forget,
                })
              )
            )
          )
        );
      }).pipe(
        Deadline.timeoutOrElse({
          duration: options?.wait === true ? bound : Deadline.OPERATION_MS,
          orElse: (): Effect.Effect<never, AskFailed | NotDelivered> =>
            receipt === undefined
              ? Effect.fail(
                  refused("Uncertain")(
                    "Ask deadline exceeded before delivery was confirmed; check pending/inbox before resending."
                  )
                )
              : Effect.fail(
                  new AskFailed({
                    code: "NoReply",
                    reason: `No reply from ${receipt.to} to ${receipt.id} within ${Duration.format(bound)}. The ask was delivered; a late answer arrives as a normal message.`,
                  })
                ),
        })
      );
    }),
    attention: (input) => attention.change(input).pipe(foreground),
    directory: Effect.fn("RatKing.directory")(function* directoryPage(params) {
      if (
        Option.exists(settings.issuer, Schema.is(ServiceIssuer)) ||
        (params.status !== undefined &&
          params.status.split(",").some((status) => status !== "retired"))
      ) {
        return yield* issuer.directory(params);
      }

      const limit = params.limit ?? 100;

      const retired = yield* directory.retired;
      let filter: "active" | "retired" | "all" = "active";

      if (params.all === true) {
        filter = "all";
      } else if (params.status !== undefined) {
        filter = "retired";
      }

      const entries = projectLocalNames(yield* directory.list, retired, filter)
        .filter((entry) => entry.name > (params.cursor ?? ""))
        .filter(
          (entry) =>
            params.match === undefined || matchesName(entry.name, params.match)
        )
        .toSorted((left, right) => (left.name < right.name ? -1 : 1));

      const resolved = yield* Effect.forEach(entries.slice(0, limit), (entry) =>
        directory.resolve(entry.name).pipe(Effect.option)
      );

      const names = projectLocalNames(
        resolved.flatMap(Option.toArray),
        retired,
        filter
      );

      const page = { names };

      if (entries.length > limit) {
        Object.assign(page, { cursor: entries.at(limit - 1)?.name });
      }

      return yield* Schema.decodeUnknownEffect(ListNames.Output)(page).pipe(
        Effect.mapError((error) => new IssuerError({ reason: String(error) }))
      );
    }),
    editPreferences: (edit) => attention.editPrefs(edit).pipe(foreground),
    flush: unlessBarred.pipe(
      Effect.andThen(awaitSelf),
      Effect.flatMap(flushOutbox)
    ),
    handled: (id) =>
      unlessBarred.pipe(Effect.andThen(confirmHandled(id)), foreground),
    list: Effect.gen(function* list() {
      const remote = yield* issuer.names.pipe(
        Effect.tapError(() =>
          Effect.logWarning("Rat King issuer directory unavailable")
        ),
        Effect.option
      );

      const names = Option.getOrElse(remote, (): readonly Resolved[] => []);

      const known = new Set((yield* directory.list).map((entry) => entry.name));

      const missing = names.filter(
        (entry) =>
          !known.has(entry.name) &&
          !isReserved(settings.reserved, entry.name) &&
          entry.document.id === entry.did
      );

      if (missing.length > 0) {
        const individually = Effect.forEach(
          missing,
          (entry) =>
            directory.record(entry.name, entry.document, entry.parent).pipe(
              Effect.tapError(() =>
                Effect.logWarning("Rat King directory entry not recorded")
              ),
              Effect.ignore
            ),
          { discard: true }
        );

        yield* directory.recordMany === undefined
          ? individually
          : directory
              .recordMany(missing)
              .pipe(Effect.catch(() => individually));
      }

      const listed = yield* directory.list;

      if (
        Option.isNone(remote) ||
        Option.isNone(settings.issuer) ||
        Option.exists(settings.issuer, Schema.is(CommandIssuer))
      ) {
        return Option.exists(settings.issuer, Schema.is(ServiceIssuer))
          ? listed
          : projectLocalNames(listed, yield* directory.retired, "active");
      }

      const current = new Map(names.map((entry) => [entry.name, entry]));

      return listed
        .filter((entry) => entry.reserved || current.has(entry.name))
        .map((entry) => ({
          ...entry,
          roleTarget: current.get(entry.name)?.roleTarget ?? false,
        }));
    }).pipe(
      Deadline.timeoutOrElse({
        duration: Deadline.OPERATION_MS,
        orElse: () =>
          Effect.gen(function* localListFallback() {
            const listed = yield* directory.list;

            return Option.exists(settings.issuer, Schema.is(ServiceIssuer))
              ? listed
              : projectLocalNames(listed, yield* directory.retired, "active");
          }),
      })
    ),
    lookup: Effect.fn("RatKing.lookupSuccessor")(
      function* lookupSuccessor(requested) {
        const own = yield* awaitSelf;
        const name = canonicalName(settings.reserved, requested);
        const aliases = settings.reserved[name]?.aliases ?? [];

        const document = yield* lookup(
          own.identity,
          didFor(settings.didTemplate, settings.reserved, name),
          true
        ).pipe(Effect.result);

        const entry = { aliases, name };

        if (Result.isSuccess(document)) {
          return entry;
        }

        if (
          document.failure.error !== "Retired" &&
          !notRegistered(document.failure)
        ) {
          return yield* refused("Uncertain")(
            "Could not check the successor directory"
          );
        }

        const route = yield* resolveRecipient(
          issuerCall(own.identity),
          name
        ).pipe(
          Deadline.timeout(ROUTE_MS),
          Effect.mapError((error) =>
            Schema.is(RoleRefusal)(error)
              ? refused(error.code)(error.reason)
              : refused("Uncertain")("Could not check the successor directory")
          ),
          Effect.result
        );

        if (document.failure.error === "Retired") {
          const onward = Result.isSuccess(route)
            ? route.success
            : Option.none();

          const reason = Option.match(onward, {
            onNone: () => document.failure.reason,
            onSome: (value) =>
              value.name === name
                ? document.failure.reason
                : `${name} is retired; use ${value.name} instead`,
          });

          return yield* refused("Retired")(reason);
        }

        if (Result.isFailure(route)) {
          return yield* route.failure;
        }

        const destination = route.success;

        if (Option.isNone(destination)) {
          return yield* refused("Uncertain")(
            "Could not check the successor directory"
          );
        }

        if (destination.value.name === name) {
          return yield* refused("UnknownName")(
            "the Rat King directory has no such name"
          );
        }

        if (
          destination.value.name === own.name ||
          destination.value.did === own.did
        ) {
          return yield* refused("Self")(
            "a name cannot succeed itself through a role"
          );
        }

        return entry;
      }
    ),
    pending: Effect.gen(function* pendingAsks() {
      if (Option.isNone(yield* Ref.get(established))) {
        return yield* threads.pending;
      }

      const journal = yield* Deferred.await(asks);
      const outbound = yield* journal.pending;

      return [
        ...(yield* threads.pending),
        ...outbound.map((entry): Received => ({
          answered: false,
          ask: true,
          did: entry.did,
          from: entry.to,
          id: entry.id,
          outbound: entry,
          preview: entry.summary,
        })),
      ];
    }),
    reply: Effect.fn("RatKing.reply")(function* reply(
      requested,
      body,
      options
    ) {
      yield* guardSecret("reply", options?.to ?? requested, body, options);
      yield* unlessBarred;

      if (options?.quiet === true && options.kind === "ask") {
        return yield* quietAsk();
      }

      const { id, record, stored } = yield* chosen(requested, options);

      const sender = yield* senderOf(record.value);

      if (Option.isNone(sender)) {
        return yield* refused("UnknownName")(
          `Sender ${record.value.did} is not in the Rat King directory`
        );
      }

      const own = yield* awaitSelf;

      const from = yield* replyRecipient(
        stored,
        sender.value,
        options?.to,
        own.identity
      );

      const recipients = recipientsFor(
        { ...record.value, from },
        own.name,
        options
      );

      const [target] = recipients;

      if (target === undefined) {
        return yield* refused("Self")("No other thread participant");
      }

      const originalId = wireId(record.value);
      const omitSelf = options?.replyAll !== false;

      const replyOptions: SendOptions = {
        queue: true,
        ...options,
        ...inheritedThreadEncryption(record.value, options),
        cc: recipients.slice(1),
        kind: replyKind(options?.kind),
        replyTo: {
          messageId: originalId,
          senderDid: record.value.did,
        },
        thread: record.value.thread ?? originalId,
      };

      if (replyOptions.kind === "ask") {
        const { delivered, sent } = yield* transmitQueued(
          target,
          body,
          replyOptions,
          () => Effect.void,
          omitSelf
        );

        yield* copyOut(delivered, sent);

        return delivered;
      }

      const attempt = replyAttempt(
        settings.state,
        own,
        Option.getOrElse(stored, () => ({
          ask: true,
          id,
          namedDid: record.value.did,
        }))
      );

      const { delivered, sent } = yield* dispatchReply(
        target,
        body,
        replyOptions,
        attempt,
        omitSelf
      );

      yield* copyOut(delivered, sent);
      yield* closeLoops(sent, {
        did: record.value.did,
        id: realId(record.value),
      });
      yield* threads.answer(id);
      yield* claimRepliedThread(record.value, originalId).pipe(
        Effect.mapError((error) =>
          refused("Partial")(
            `Reply accepted by ${delivered.to} (id ${delivered.id}); thread claim failed: ${reasonOf(error)}. Retry thread-claim only.`
          )
        )
      );

      if (
        record.value.relay !== undefined &&
        settings.relays.some(
          (relay) =>
            relay.name === record.value.relay?.name && relay.mode === "front"
        )
      ) {
        yield* confirmHandled(id, record.value.did).pipe(
          Effect.mapError((error) =>
            refused("Partial")(
              `Reply accepted by ${delivered.to} (id ${delivered.id}); handled confirmation failed: ${reasonOf(error)}. Use handled to retry only the confirmation.`
            )
          )
        );
      }

      return withHint(
        delivered,
        quietHintFor(sent, options?.quiet, record.value.ask)
      );
    }, foreground),
    retire: Effect.fn("RatKing.retire")(function* retire(successor) {
      const own = yield* awaitSelf;

      const input = yield* Schema.decodeUnknownEffect(
        Schema.toEncoded(Runtime.Data)
      )(
        Option.match(successor, {
          onNone: () => ({ name: own.name }),
          onSome: (next) => ({ name: own.name, successor: next }),
        })
      ).pipe(Effect.mapError(() => refused("NotAttempted")("Invalid name")));

      const response = yield* Transport.use((transport) =>
        transport.request({
          input,
          method: "POST",
          nsid: Retire.Method.nsid,
          params: undefined,
        })
      ).pipe(
        Effect.provide(
          transportLayer(
            settings.endpoint,
            `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
            own.identity
          )
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(() =>
          refused("Uncertain")("Name authority is unreachable")
        )
      );

      if (response.status !== 200) {
        const error = Schema.decodeUnknownOption(
          Schema.Struct({
            error: Schema.String,
            message: Schema.optionalKey(Schema.String),
          })
        )(response.body);

        return yield* refused(
          response.status >= 500 ? "Uncertain" : "Rejected"
        )(
          Option.match(error, {
            onNone: () => `Name authority answered HTTP ${response.status}`,
            onSome: (body) =>
              body.message === undefined || body.message === body.error
                ? body.error
                : `${body.error}: ${body.message}`,
          })
        );
      }

      const retirement = yield* Schema.decodeUnknownEffect(Retire.Output)(
        response.body
      ).pipe(
        Effect.mapError(() =>
          refused("Uncertain")("Name authority answered with an invalid body")
        )
      );

      yield* directory
        .recordRetired(own.name, Option.getOrUndefined(successor))
        .pipe(
          Effect.tapError((failure) =>
            Effect.logWarning(
              "Name IS retired; local retired overlay update failed",
              { reason: failure.reason }
            )
          ),
          Effect.ignore
        );

      return { ...retirement, left: leftLine(settings, retirement) };
    }, foreground),
    roles: Effect.gen(function* roles() {
      const own = yield* awaitSelf;

      return yield* listRoles(issuerCall(own.identity)).pipe(
        Effect.mapError((error) => refused("Uncertain")(error.reason))
      );
    }).pipe(foreground),
    run,
    send: Effect.fn("RatKing.send")(function* send(to, body, options) {
      yield* guardSecret("send", to, body, options);

      if (options?.quiet === true && options.kind === "ask") {
        return yield* quietAsk();
      }

      const attempt =
        options?.replyTo === undefined || options.kind === "ask"
          ? undefined
          : replyAttempt(settings.state, yield* awaitSelf, {
              ask: true,
              id: options.replyTo.messageId,
              requireDid: options.replyTo.senderDid,
            });

      const sending = { queue: true, ...options };

      const { delivered, sent } = yield* attempt === undefined
        ? transmitQueued(to, body, sending, () => Effect.void)
        : dispatchReply(to, body, sending, attempt, false);

      yield* copyOut(delivered, sent);
      yield* closeLoops(sent);

      const hint =
        sent.kind === "message" && options?.quiet !== true
          ? plainHint(sent)
          : quietHintFor(sent, options?.quiet);

      return withHint(delivered, hint);
    }, foreground),
    status: Effect.gen(function* status() {
      const current = yield* Ref.get(established);

      const pendingAsks = (yield* Deferred.isDone(asks))
        ? yield* (yield* Deferred.await(asks)).pending
        : [];

      const outbox = yield* Option.match(current, {
        onNone: () =>
          Effect.succeed(Option.none<Result.Result<OutboxSummary, string>>()),
        onSome: ({ name }) => outboxSummary(name).pipe(Effect.map(Option.some)),
      });

      return {
        endpoint: settings.endpoint,
        openAsks: pendingAsks.filter(
          (ask) => ask.state === "pending" || ask.state === "nudged"
        ).length,
        outbox: outbox.pipe(
          Option.flatMap(Result.getSuccess),
          Option.getOrUndefined
        ),
        outboxUnreadable: outbox.pipe(
          Option.flatMap(Result.getFailure),
          Option.getOrUndefined
        ),
        quarantine: yield* Option.match(current, {
          onNone: () =>
            Effect.succeed<Quarantined>({ count: 0, latest: Option.none() }),
          onSome: ({ name }) =>
            quarantined(quarantineDir(name)).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path)
            ),
        }),
        reader: yield* currentReader,
        self: current.pipe(Option.map(({ did, name }) => ({ did, name }))),
      };
    }),
  });

  return Context.make(RatKing, ratking).pipe(
    Context.add(
      ReaderControl,
      ReaderControl.of({
        claim: Ref.get(claimGate).pipe(
          Effect.flatMap((gate): Effect.Effect<ClaimOutcome> => {
            if (Option.isNone(gate)) {
              return Effect.succeed(ClaimOutcome.Idle({ gate: "absent" }));
            }

            return liveRival.pipe(
              Effect.flatMap((rival): Effect.Effect<ClaimOutcome> => {
                if (Option.isSome(rival)) {
                  return Effect.succeed(
                    ClaimOutcome.Held({ holder: rival.value })
                  );
                }

                return Deferred.succeed(gate.value, true).pipe(
                  Effect.as(ClaimOutcome.Requested({ gate: "released" }))
                );
              })
            );
          })
        ),
      })
    ),
    Context.add(
      Inbox,
      Inbox.of({
        admitted,
        attach,
        change,
        editPrefs,
        filterArrival: Effect.fn("RatKing.filterArrival")(
          function* filterArrival(id) {
            const own = yield* awaitSelf;

            const journal = yield* (yield* localMail(own.name))
              .find(id)
              .pipe(Effect.orElseSucceed(() => Option.none<ReceivedMail>()));

            const used = refParts(id).id;

            const findArrival = Effect.fnUntraced(function* findArrival() {
              if (!isMessageId(used)) {
                return null;
              }

              let beforeSeq: number | undefined;

              while (true) {
                const page = yield* readPage({
                  id,
                  scope: "history",
                  ...(beforeSeq === undefined ? undefined : { beforeSeq }),
                });

                if (page.unreadable.some((entry) => entry.id === used)) {
                  return yield* refused("NotAttempted")(
                    "A matching message could not be verified"
                  );
                }

                const match = oneEach(
                  page.messages,
                  id,
                  ({ received }) => received
                )
                  .toSorted((a, b) => a.seq - b.seq)
                  .at(0);

                if (match !== undefined || page.nextBeforeSeq === undefined) {
                  return match;
                }

                if (
                  beforeSeq !== undefined &&
                  page.nextBeforeSeq >= beforeSeq
                ) {
                  return yield* refused("NotAttempted")(
                    "Mailbox cursor did not move backwards"
                  );
                }

                beforeSeq = page.nextBeforeSeq;
              }
            });

            const found: Option.Option<{
              readonly received: Inbound | InboundRecord;
              readonly source: FilterArrival["source"];
            }> = Option.isSome(journal)
              ? Option.some({
                  received: journal.value.received,
                  source: "journal",
                })
              : Option.map(
                  Option.fromNullishOr(yield* findArrival()),
                  ({ received }) => ({ received, source: "mailbox" })
                );

            if (Option.isNone(found)) {
              return Option.none<FilterArrival>();
            }

            const { received, source } = found.value;

            const did =
              "via" in received && received.via !== undefined
                ? received.via.deskDid
                : received.did;

            const known = yield* directory.nameOf(did);

            return Option.some({
              received,
              sender: senderName({
                claimed: received.from,
                did,
                known,
                reserved: settings.reserved,
                template: settings.didTemplate,
                verified: received.verified,
              }),
              source,
            });
          }
        ),
        filterLevers: attention.fetchPrefs.pipe(
          Effect.map((prefs) => ({
            enabled: settings.attentionLevers === true,
            prefs,
          })),
          Effect.mapError((failure) =>
            Schema.is(NotDelivered)(failure) ? failure : unreachable(failure)
          )
        ),
        follow,
        hold,
        holder,
        levers,
        locate,
        peek,
        peerDocument,
        readPage,
        readReceived: (id) =>
          awaitSelf.pipe(
            Effect.flatMap(({ name }) => localMail(name)),
            Effect.flatMap((mail) =>
              mail.find(id).pipe(
                Effect.mapError(() =>
                  refused("NotAttempted")(
                    "Could not read the local received mail journal"
                  )
                ),
                Effect.flatMap((found) => {
                  const failure = saveFailures.get(id);

                  return Option.isNone(found) && failure !== undefined
                    ? Effect.fail(refused("NotAttempted")(failure))
                    : Option.match(found, {
                        onNone: () => Effect.succeedNone,
                        onSome: (saved) => onlySender(id, saved),
                      });
                })
              )
            )
          ),
        sentBySelf,
        statusOf,
        t3ProbeReader,
      })
    )
  );
});

export const ratKingLayer = Layer.effectContext(makeRatKing).pipe(
  Layer.provide(threadsLayer)
);
