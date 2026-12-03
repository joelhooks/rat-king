/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC adapters. */
import { Clock, Duration, Effect, Schema } from "effect";

export const armPeerLookupNsid = "admin.armPeerLookupReceipts";

export const readPeerLookupNsid = "admin.getPeerLookupReceipts";

export const closePeerLookupNsid = "admin.closePeerLookupReceipts";

export const discardPeerLookupNsid = "admin.discardPeerLookupReceipts";

export const CorrelationId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{16,128}$/u)
);

const ServiceDid = Schema.String.check(Schema.isPattern(/^did:web:\S+$/u));

export const PeerLookupArm = Schema.Struct({
  correlationId: CorrelationId,
  expiresAt: Schema.Int,
  issuerCommit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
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

export const peerLookupHeaders = {
  correlation: "x-ratking-lookup-correlation",
  kind: "x-ratking-lookup-kind",
} as const;

export const PeerLookupKind = Schema.Literals(["freshProbe", "fixedFixture"]);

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

export const PeerLookupTag = Schema.Struct({
  correlationId: CorrelationId,
  kind: PeerLookupKind,
});

export const lookupTag = (headers: Headers) => {
  const correlationId = headers.get(peerLookupHeaders.correlation);

  if (correlationId === null) {
    return null;
  }

  return (
    Schema.decodeUnknownOption(PeerLookupTag)({
      correlationId,
      kind: headers.get(peerLookupHeaders.kind),
    }).valueOrUndefined ?? null
  );
};

export const PeerLookupClaim = Schema.Struct({
  ...PeerLookupTag.fields,
  serviceDid: ServiceDid,
});

export type PeerLookupClaimValue = typeof PeerLookupClaim.Type;

export interface PeerLookupPermit extends PeerLookupClaimValue {
  readonly expiresAt: number;
  readonly issuerCommit: string;
  readonly reservationId: number;
  readonly reservedAt: number;
}

export const PeerLookupReceipt = Schema.Struct({
  bootstrapMemo: Schema.NullOr(BootstrapMemo),
  completedAt: Schema.Int,
  correlationId: CorrelationId,
  decision: Decision,
  did: Schema.String,
  dispatch: Attempt,
  issuerCommit: Schema.String,
  kind: PeerLookupKind,
  wake: Attempt,
});

export type PeerLookupReceiptValue = typeof PeerLookupReceipt.Type;

export type ReceiptDraft = Omit<PeerLookupReceiptValue, "issuerCommit">;

export interface LookupTrace {
  bootstrapMemo: PeerLookupReceiptValue["bootstrapMemo"];
  decision:
    | PeerLookupReceiptValue["decision"]
    | "issuerPositive"
    | "unobserved";
  dispatch: PeerLookupReceiptValue["dispatch"];
  otherDispatch: PeerLookupReceiptValue["dispatch"];
  reachMissing: boolean;
  registeredCalls: number;
  wake: PeerLookupReceiptValue["wake"];
}

export const newLookupTrace = (): LookupTrace => ({
  bootstrapMemo: null,
  decision: "unobserved",
  dispatch: "none",
  otherDispatch: "none",
  reachMissing: false,
  registeredCalls: 0,
  wake: "none",
});

export const WindowFault = Schema.Literals([
  "duplicateSlot",
  "capacity",
  "writeUnacknowledged",
  "issuerPositive",
  "unobservedBranch",
  "commitMismatch",
  "armCheckFailed",
  "reserveFailed",
]);

export type WindowFaultValue = typeof WindowFault.Type;

export interface PeerLookupWindow {
  readonly correlationId: string;
  readonly dispatch: LookupTrace["dispatch"] | null;
  readonly outstanding: readonly PeerLookupPermit["kind"][];
  readonly reason: WindowFaultValue | null;
  readonly rows: readonly (PeerLookupReceiptValue & {
    readonly confirmed: boolean;
  })[];
  readonly ignoredAfterComplete: number;
  readonly state: "pending" | "invalid" | "inconclusive" | "complete";
}

export const receiptAckMillis = 10_000;

export const maxArmMillis = 30 * 60 * 1000;

export type ReceiptFault = Extract<
  WindowFaultValue,
  "issuerPositive" | "writeUnacknowledged" | "unobservedBranch"
>;

export const armCheckMillis = 500;

export type LookupCaptureFault = "armCheckFailed" | "reserveFailed";

export interface LookupEvidenceWriter {
  readonly faultPeerLookupCapture: (
    claim: PeerLookupClaimValue,
    workerCommit: string,
    reason: LookupCaptureFault
  ) => Promise<void>;
  readonly reservePeerLookup: (
    claim: PeerLookupClaimValue,
    workerCommit: string
  ) => Promise<PeerLookupPermit | null>;
  readonly stagePeerLookupReceipt: (
    permit: PeerLookupPermit,
    row: ReceiptDraft
  ) => Promise<boolean>;
  readonly confirmPeerLookupReceipt: (
    permit: PeerLookupPermit
  ) => Promise<boolean>;
  readonly sealPeerLookupReceipt: (permit: PeerLookupPermit) => Promise<void>;
  readonly invalidatePeerLookupWindow: (
    permit: PeerLookupPermit,
    reason: ReceiptFault,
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

export const faultLookupCapture = (
  writer: () => LookupEvidenceWriter,
  claim: PeerLookupClaimValue,
  workerCommit: string,
  reason: LookupCaptureFault
) =>
  evidenceCall(() =>
    writer().faultPeerLookupCapture(claim, workerCommit, reason)
  ).pipe(Effect.ignoreCause);

export const finishLookupEvidence = Effect.fn("Issuer.finishLookupEvidence")(
  function* finishLookupEvidence(
    writer: () => LookupEvidenceWriter,
    claim: PeerLookupClaimValue,
    workerCommit: string,
    did: string,
    trace: LookupTrace
  ) {
    const completedAt = yield* Clock.currentTimeMillis;

    const permit = yield* evidenceCall(() =>
      writer().reservePeerLookup(claim, workerCommit)
    ).pipe(Effect.catchCause(() => Effect.succeed(null)));

    if (permit === null) {
      yield* faultLookupCapture(writer, claim, workerCommit, "reserveFailed");

      return;
    }

    const dispatch =
      trace.otherDispatch === "attempted" ? "attempted" : trace.dispatch;

    const invalidate = (reason: ReceiptFault) =>
      evidenceCall(() =>
        writer().invalidatePeerLookupWindow(permit, reason, dispatch)
      ).pipe(Effect.ignoreCause);

    const { bootstrapMemo, decision, registeredCalls, wake } = trace;

    if (
      trace.reachMissing ||
      decision === "unobserved" ||
      registeredCalls !== 1
    ) {
      yield* invalidate("unobservedBranch");

      return;
    }

    if (decision === "issuerPositive") {
      yield* invalidate("issuerPositive");

      return;
    }

    const row: ReceiptDraft = {
      bootstrapMemo,
      completedAt,
      correlationId: permit.correlationId,
      decision,
      did,
      dispatch,
      kind: permit.kind,
      wake,
    };

    const confirmed = yield* evidenceCall(() =>
      writer().stagePeerLookupReceipt(permit, row)
    ).pipe(
      Effect.flatMap((staged) =>
        staged
          ? evidenceCall(() => writer().confirmPeerLookupReceipt(permit))
          : Effect.succeed(false)
      ),
      Effect.catchCause(() => Effect.succeed(false))
    );

    yield* confirmed
      ? evidenceCall(() => writer().sealPeerLookupReceipt(permit)).pipe(
          Effect.ignoreCause
        )
      : invalidate("writeUnacknowledged");
  }
);
