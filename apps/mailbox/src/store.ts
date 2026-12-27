import type * as Prefs from "@rat-king/lexicon/attention.prefs";
import type * as Status from "@rat-king/lexicon/attention.status";
import type * as Defs from "@rat-king/lexicon/defs";
import type * as List from "@rat-king/lexicon/mailbox.list";
import * as RuntimeLease from "@rat-king/lexicon/runtime.lease";
import { XrpcFailure as XrpcFailureClass } from "@rat-king/lexicon/xrpc-failure";
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Context, Effect, Schema } from "effect";

import { failure } from "./failure.ts";
import type { NameStateValue } from "./name-state.ts";

export interface Message {
  readonly critical?: boolean;
  readonly delegationPending?: {
    readonly copyId: string;
    readonly delegateDid: string;
    readonly delegateName: string;
    readonly desk: string;
  };
  readonly canonicalBytes: string;
  readonly envelope: Defs.EncryptedEnvelopeValue;
  readonly admission: Defs.ReceiptValue;
  readonly current: Defs.ReceiptValue;
}

const LegacyLease = Schema.Struct({
  expiresAt: Schema.Int,
  generation: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
  ),
  leaseId: Schema.String,
  renders: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const Lease = Schema.Union([
  Schema.Struct({
    ...LegacyLease.fields,
    attemptHash: Schema.optionalKey(Schema.String),
    did: RuntimeLease.Main.schema.fields.did,
    harness: RuntimeLease.Main.schema.fields.harness,
    issuedAt: Schema.Int,
  }),
  LegacyLease,
]);

export type LeaseValue = typeof Lease.Type;

export const Retirement = Schema.Struct({
  by: Schema.String,
  name: Schema.String,
  retiredAt: Schema.Int,
  successor: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.Int),
});

export type RetirementValue = typeof Retirement.Type;

export type Event = List.OutputValue["events"][number];

export interface QuietBacklog {
  readonly count: number;
  readonly oldestAt: string;
}

export const Listing = Schema.Struct({
  exceptions: Schema.Array(Schema.Int),
  listedAt: Schema.Int,
  throughSeq: Schema.Int,
});

export const OpenLetter = Schema.Struct({
  expiresAt: Schema.NullOr(Schema.String),
  sender: Schema.String,
});

export interface ReadTransaction {
  readonly openLetters: (limit: number) => readonly (typeof OpenLetter.Type)[];
  readonly listing: () => typeof Listing.Type | undefined;
  readonly waitingThrough: (
    through: number,
    limit: number
  ) => readonly Message[];
  readonly admissionsThrough: (
    through: number,
    limit: number
  ) => readonly Message[];
  readonly attentionPreferences: () => Prefs.MainValue | undefined;
  readonly attentionStatus: () => Status.MainValue | undefined;
  readonly admissionsById: (id: string) => readonly Message[];
  readonly delivered: () => readonly Message[];
  readonly pendingDelegations: () => readonly Message[];
  readonly recipient: () => string;
  readonly get: (sender: string, tid: string) => Message | undefined;
  readonly watermark: () => number;
  readonly events: (
    after: number,
    through: number,
    limit: number
  ) => readonly Event[];
  readonly unreadThrough: (
    through: number,
    limit: number
  ) => readonly Message[];
  readonly lastAckAt: () => string | undefined;
  readonly lease: () => LeaseValue | undefined;
  readonly quietBacklog: (
    since: string,
    except: Defs.MessageRefValue
  ) => QuietBacklog | undefined;
  readonly document: () => Defs.DidDocumentValue | undefined;
  readonly retirement: () => RetirementValue | undefined;
}

export interface Transaction extends ReadTransaction {
  readonly setListing: (listing: typeof Listing.Type) => void;
  readonly nextPosition: (now: number) => { previousSeq: number; seq: number };
  readonly setAttentionPreferences: (prefs: Prefs.MainValue) => void;
  readonly setAttentionStatus: (status: Status.MainValue) => void;
  readonly put: (message: Message) => void;
  readonly append: (event: Event) => void;
  readonly setLease: (lease: LeaseValue) => void;
  readonly setDocument: (document: Defs.DidDocumentValue) => void;
  readonly setRetirement: (retirement: RetirementValue | undefined) => void;
}

export class MailboxStore extends Context.Service<
  MailboxStore,
  {
    readonly cursorSecret: () => Uint8Array;
    readonly readTransaction: <A>(
      operation: (tx: ReadTransaction) => A
    ) => Effect.Effect<A, XrpcFailure>;
    readonly transaction: <A>(
      operation: (tx: Transaction) => A
    ) => Effect.Effect<A, XrpcFailure>;
    readonly standingTransaction: <A>(
      now: number,
      operation: (tx: Transaction, stage: () => NameStateValue) => A
    ) => Effect.Effect<A, XrpcFailure>;
  }
>()("mailbox/Store") {}

export const storageOperation = <A>(operation: () => A) =>
  Effect.try({
    catch: (cause) =>
      Schema.is(XrpcFailureClass)(cause)
        ? cause
        : failure("MailboxUnavailable", 503),
    try: operation,
  });
