/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC adapters. */
import { Clock, Duration, Effect, Schema } from "effect";

export const armPeerLookupNsid = "admin.armPeerLookupReceipts";

export const readPeerLookupNsid = "admin.getPeerLookupReceipts";

export const closePeerLookupNsid = "admin.closePeerLookupReceipts";

export const CorrelationId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{16,128}$/u)
);

const ServiceDid = Schema.String.check(Schema.isPattern(/^did:web:\S+$/u));

export const PeerLookupArm = Schema.Struct({
  correlationId: CorrelationId,
  expiresAt: Schema.Int,
  issuerCommit: Schema.String,
  serviceDid: ServiceDid,
});

export type PeerLookupArmValue = typeof PeerLookupArm.Type;

export const SignedPeerLookupArm = Schema.Struct({
  grant: PeerLookupArm,
  keyId: Schema.String,
  operatorDid: ServiceDid,
  signature: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u)),
});

export const peerLookupArmBytes = ({
  grant,
  keyId,
  operatorDid,
}: Omit<typeof SignedPeerLookupArm.Type, "signature">) =>
  new TextEncoder().encode(
    `ratking.peer-lookup-arm.v1\n${JSON.stringify([
      operatorDid,
      keyId,
      grant.correlationId,
      grant.serviceDid,
      grant.expiresAt,
      grant.issuerCommit,
    ])}`
  );

const Kind = Schema.Literals(["freshProbe", "fixedFixture"]);

const Attempt = Schema.Literals(["none", "attempted"]);

const Decision = Schema.Literals([
  "issuerNegative",
  "bootstrapBypass",
  "configured",
  "cachedDocument",
  "unavailable",
]);

const BootstrapMemo = Schema.Literals([
  "freshFetch",
  "memoTrue",
  "memoInfinite",
]);

export const PeerLookupClaim = Schema.Struct({
  correlationId: CorrelationId,
  kind: Kind,
  serviceDid: ServiceDid,
});

export type PeerLookupClaimValue = typeof PeerLookupClaim.Type;

export interface PeerLookupPermit extends PeerLookupClaimValue {
  readonly expiresAt: number;
  readonly issuerCommit: string;
}

export const PeerLookupReceipt = Schema.Struct({
  bootstrapMemo: Schema.NullOr(BootstrapMemo),
  completedAt: Schema.Int,
  correlationId: CorrelationId,
  decision: Decision,
  did: Schema.String,
  dispatch: Attempt,
  issuerCommit: Schema.String,
  kind: Kind,
  wake: Attempt,
});

export type PeerLookupReceiptValue = typeof PeerLookupReceipt.Type;

export type ReceiptDraft = Omit<PeerLookupReceiptValue, "issuerCommit">;

export interface LookupTrace {
  bootstrapMemo: PeerLookupReceiptValue["bootstrapMemo"];
  decision: PeerLookupReceiptValue["decision"] | "issuerPositive";
  dispatch: PeerLookupReceiptValue["dispatch"];
  wake: PeerLookupReceiptValue["wake"];
}

export const newLookupTrace = (): LookupTrace => ({
  bootstrapMemo: null,
  decision: "unavailable",
  dispatch: "none",
  wake: "none",
});

export const WindowFault = Schema.Literals([
  "duplicateSlot",
  "capacity",
  "writeUnacknowledged",
  "issuerPositive",
]);

export type WindowFaultValue = typeof WindowFault.Type;

export interface PeerLookupWindow {
  readonly correlationId: string;
  readonly dispatch: LookupTrace["dispatch"] | null;
  readonly reason: WindowFaultValue | null;
  readonly rows: readonly PeerLookupReceiptValue[];
  readonly state: "pending" | "invalid" | "inconclusive" | "complete";
}

export const receiptAckMillis = 2000;

export interface LookupEvidenceWriter {
  readonly stagePeerLookupReceipt: (
    permit: PeerLookupPermit,
    row: ReceiptDraft
  ) => Promise<boolean>;
  readonly confirmPeerLookupReceipt: (
    permit: PeerLookupPermit,
    completedAt: number
  ) => Promise<void>;
  readonly invalidatePeerLookupWindow: (
    permit: PeerLookupPermit,
    reason: "issuerPositive" | "writeUnacknowledged",
    dispatch: LookupTrace["dispatch"]
  ) => Promise<void>;
}

const evidenceCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ catch: () => "unacknowledged" as const, try: run }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(receiptAckMillis),
      orElse: () => Effect.fail("unacknowledged" as const),
    })
  );

export const finishLookupEvidence = Effect.fn("Issuer.finishLookupEvidence")(
  function* finishLookupEvidence(
    writer: () => LookupEvidenceWriter,
    permit: PeerLookupPermit,
    did: string,
    trace: LookupTrace
  ) {
    const invalidate = (reason: "issuerPositive" | "writeUnacknowledged") =>
      evidenceCall(() =>
        writer().invalidatePeerLookupWindow(permit, reason, trace.dispatch)
      ).pipe(Effect.ignore);

    if (trace.decision === "issuerPositive") {
      yield* invalidate("issuerPositive");

      return;
    }

    const completedAt = yield* Clock.currentTimeMillis;

    const row: ReceiptDraft = {
      ...trace,
      completedAt,
      correlationId: permit.correlationId,
      decision: trace.decision,
      did,
      kind: permit.kind,
    };

    const staged = yield* evidenceCall(() =>
      writer().stagePeerLookupReceipt(permit, row)
    ).pipe(
      Effect.catch(() =>
        invalidate("writeUnacknowledged").pipe(Effect.as(false))
      )
    );

    if (staged) {
      yield* evidenceCall(() =>
        writer().confirmPeerLookupReceipt(permit, completedAt)
      ).pipe(Effect.ignore);
    }
  }
);
