/* oxlint-disable typescript/promise-function-async -- Durable Object RPC and lazy Promise adapters return runtime promises. */
import { sign } from "@rat-king/envelope/envelope";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import { Clock, Effect, Latch, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { flow } from "effect/Function";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { base64url, serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import { bundle } from "../../src/bundle.ts";
import { Issuer as LiveIssuer } from "../../src/issuer-object.ts";
import { issuerInstance } from "../../src/issuer-policy.ts";
import {
  armPeerLookupNsid,
  closePeerLookupNsid,
  discardPeerLookupNsid,
  PeerLookupReceipt,
  peerLookupArmBytes,
  readPeerLookupNsid,
  receiptAckMillis,
} from "../../src/peer-lookup-evidence.ts";
import type {
  PeerLookupClaimValue,
  PeerLookupPermit,
  ReceiptDraft,
  ReceiptFault,
  LookupTrace,
} from "../../src/peer-lookup-evidence.ts";
import worker from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";
import type { Mailbox } from "./peer-lookup-mailbox.ts";
import { candidateDocument } from "./peer-lookup-mailbox.ts";

export { AuthTokens } from "../../src/worker.ts";

export { Mailbox } from "./peer-lookup-mailbox.ts";

const operatorDid = "did:web:operator.example.invalid";

const serviceDid = "did:web:service.example.invalid";

const otherDid = "did:web:other.example.invalid";

const absent = "did:web:absent.example.invalid";

const rejected = "did:web:reject.example.invalid";

const delayed = "did:web:delay.example.invalid";

const bootstrap = "did:web:bootstrap.example.invalid";

const memoCandidate = "did:web:bootstrap-memo.example.invalid";

const raced = "did:web:race.example.invalid";

const issuerDispatch = "did:web:issuer-dispatch.example.invalid";

const workerDispatch = "did:web:worker-dispatch.example.invalid";

const missingReach = "did:web:missing-reach.example.invalid";

const missingMailboxObserver =
  "did:web:missing-mailbox-observer.example.invalid";

const agentDispatch = "did:web:agent-dispatch.example.invalid";

const issuerBootstrapDispatch =
  "did:web:issuer-bootstrap-dispatch.example.invalid";

const unknownMailboxId = "did:web:unknown-mailbox-id.example.invalid";

const unavailable = "did:web:unavailable.example.invalid";

const lostWrite = "did:web:lost-write.example.invalid";

const plcOperator = "did:plc:syntheticoperator";

export class Issuer extends LiveIssuer {
  private readonly reserveGate = Latch.makeUnsafe();
  private readonly armGate = Latch.makeUnsafe();
  private readonly stageGate = Latch.makeUnsafe();
  private readonly staged = Latch.makeUnsafe();
  private readonly armFailures = new Set<string>();
  private readonly heldArms = new Set<string>();

  releaseLookupFixtures() {
    this.reserveGate.openUnsafe();
    this.armGate.openUnsafe();
    this.stageGate.openUnsafe();
  }

  holdsArmCheck(correlationId: string) {
    return this.heldArms.has(correlationId);
  }

  awaitStagedFixture() {
    return Effect.runPromise(this.staged.await);
  }

  ageLookupReservation(correlationId: string, now: number) {
    this.ctx.storage.sql.exec(
      "UPDATE peer_lookup_slots SET reserved_at=? WHERE correlation_id=? AND sealed=0",
      now - receiptAckMillis,
      correlationId
    );
  }

  override activePeerLookup(claim: PeerLookupClaimValue, workerCommit: string) {
    if (this.armFailures.has(claim.correlationId)) {
      return super.activePeerLookup(claim, workerCommit);
    }

    if (claim.correlationId.startsWith("arm-error-")) {
      this.armFailures.add(claim.correlationId);

      return Promise.reject(new TestFailure({ message: "Failed arm check" }));
    }

    if (claim.correlationId.startsWith("arm-timeout-")) {
      this.armFailures.add(claim.correlationId);
      this.heldArms.add(claim.correlationId);

      return Effect.runPromise(
        this.armGate.await.pipe(
          Effect.andThen(
            Effect.sync(() => this.heldArms.delete(claim.correlationId))
          ),
          Effect.andThen(
            Effect.promise(() => super.activePeerLookup(claim, workerCommit))
          )
        )
      );
    }

    return super.activePeerLookup(claim, workerCommit);
  }

  override stagePeerLookupReceipt(permit: PeerLookupPermit, row: ReceiptDraft) {
    const stage = () => super.stagePeerLookupReceipt(permit, row);

    return Effect.runPromise(
      Effect.gen({ self: this }, function* forceWrite() {
        if (row.did === rejected || row.did === lostWrite) {
          return yield* new TestFailure({
            message: "Forced receipt write failure",
          });
        }

        const staged = yield* Effect.promise(stage);

        if (row.did === delayed) {
          yield* this.staged.open;
          yield* this.stageGate.await;
        }

        return staged;
      })
    );
  }

  override reservePeerLookup(
    claim: PeerLookupClaimValue,
    workerCommit: string
  ) {
    const reserve = () => super.reservePeerLookup(claim, workerCommit);

    if (claim.correlationId.startsWith("reserve-error-")) {
      return Promise.resolve(null);
    }

    return claim.correlationId.startsWith("slow-reservation-")
      ? Effect.runPromise(
          this.reserveGate.await.pipe(Effect.andThen(Effect.promise(reserve)))
        )
      : reserve();
  }

  override confirmPeerLookupReceipt(permit: PeerLookupPermit) {
    const confirm = () => super.confirmPeerLookupReceipt(permit);

    return Effect.runPromise(
      Effect.gen(function* confirmFixture() {
        const confirmed = yield* Effect.promise(confirm);

        if (
          permit.kind === "freshProbe" &&
          permit.correlationId.startsWith("confirm-error-")
        ) {
          return yield* new TestFailure({
            message: "Confirm committed but acknowledgement was lost",
          });
        }

        return confirmed;
      })
    );
  }

  override invalidatePeerLookupWindow(
    permit: PeerLookupPermit,
    reason: ReceiptFault,
    dispatch: LookupTrace["dispatch"]
  ) {
    if (permit.correlationId.startsWith("lost-invalidation-")) {
      return Promise.reject(
        new TestFailure({ message: "Forced invalidation failure" })
      );
    }

    return super.invalidatePeerLookupWindow(permit, reason, dispatch);
  }

  override directoryDocument(did: string) {
    return did === unavailable
      ? Promise.reject(new TestFailure({ message: "Directory unavailable" }))
      : super.directoryDocument(did);
  }

  override observeDirectoryBootstrap(candidate: string, configured?: string) {
    return candidate === "did:web:missing-bootstrap-observer.example.invalid"
      ? Promise.reject(new TestFailure({ message: "method not found" }))
      : super.observeDirectoryBootstrap(candidate, configured);
  }

  override observeDirectoryPeerState(did: string, configured?: string) {
    return did === missingReach
      ? Promise.reject(new TestFailure({ message: "method not found" }))
      : super.observeDirectoryPeerState(did, configured);
  }

  corruptLookupWindow(correlationId: string) {
    this.ctx.storage.sql.exec(
      "UPDATE peer_lookup_windows SET fault='synthetic-corruption' WHERE correlation_id=?",
      correlationId
    );
  }

  protected override readPeerForLookup(did: string, refreshCutover: boolean) {
    const read = super.readPeerForLookup(did, refreshCutover);

    return Effect.gen({ self: this }, function* readPeerFixture() {
      const state = yield* read;

      if (did === raced) {
        const next = yield* candidateDocument(did).pipe(Effect.orDie);
        yield* Effect.promise(() =>
          this.cacheDirectoryDocument(JSON.stringify(next))
        );
      }

      return state;
    });
  }
}

interface FixtureBindings extends Omit<Bindings, "ISSUER" | "MAILBOX"> {
  readonly ISSUER: DurableObjectNamespace<Issuer>;
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const check = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

const Body = Schema.Struct({
  dispatch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.String),
  ignoredAfterComplete: Schema.optionalKey(Schema.Int),
  outstanding: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rows: Schema.optionalKey(
    Schema.Array(
      PeerLookupReceipt.mapFields((fields) => ({
        ...fields,
        confirmed: Schema.Boolean,
      }))
    )
  ),
  state: Schema.optionalKey(Schema.String),
});

const wireResponse = (response: Response) =>
  Effect.promise(() => response.arrayBuffer()).pipe(
    Effect.map((bytes) =>
      JSON.stringify([
        response.status,
        [...response.headers],
        [...new Uint8Array(bytes)],
      ])
    )
  );

const responseBody = (response: Response) =>
  Effect.promise(() => response.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Body))
  );

export default {
  test: flow(
    Effect.fn("Fixture.peerLookupReceipts")(function* peerLookupReceipts(
      ...[, env]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      const operator = yield* identity(operatorDid);
      const operatorKey = yield* importSigning(operator);
      const service = yield* identity(serviceDid);
      const other = yield* identity(otherDid);
      const unsupportedOperator = { ...operator, did: plcOperator };
      const operatorDoc = yield* document(operator);
      const serviceDoc = yield* document(service);
      const otherDoc = yield* document(other);
      const calls: string[] = [];
      const issuer = env.ISSUER.getByName(issuerInstance);
      let wakes = 0;

      const hostedWake = () => {
        wakes += 1;

        return Promise.resolve();
      };

      const mailboxes = new Proxy(env.MAILBOX, {
        get(target, field) {
          if (field === "getByName") {
            return (did: string) => {
              calls.push(did);

              return target.getByName(did);
            };
          }

          if (field === "idFromName") {
            return (did: string) => target.idFromName(did);
          }

          if (field === "idFromString") {
            return (id: string) => target.idFromString(id);
          }

          if (field === "get") {
            return (id: DurableObjectId) => target.get(id);
          }

          if (field === "newUniqueId") {
            return () => target.newUniqueId();
          }

          throw new Error(
            `Unexpected Mailbox namespace field: ${String(field)}`
          );
        },
      });

      const call = Effect.fn("Fixture.call")(function* call(
        nsid: string,
        options: {
          readonly caller?: typeof operator;
          readonly input?: Schema.Json;
          readonly query?: URLSearchParams;
          readonly correlation?: string | undefined;
          readonly kind?: string;
          readonly bootstrap?: boolean;
          readonly noContext?: boolean;
          readonly hideService?: boolean;
          readonly isolatedIssuer?: boolean;
        } = {}
      ) {
        const caller = options.caller ?? operator;
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const token = yield* serviceToken(
          {
            aud: `${env.SERVICE_DID}#mailbox`,
            exp: now + 60,
            iat: now,
            iss: caller.did,
            jti: uuidV4Unsafe(),
            lxm: nsid,
          },
          yield* importSigning(caller),
          `${caller.did}#atproto`
        );

        const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");

        const headers = new Headers({
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        });

        url.search = options.query?.toString() ?? "";

        if (options.correlation !== undefined) {
          headers.set("x-ratking-lookup-correlation", options.correlation);
          headers.set("x-ratking-lookup-kind", options.kind ?? "freshProbe");
        }

        const request = new Request(
          url,
          options.input === undefined
            ? { headers }
            : {
                body: JSON.stringify(options.input),
                headers,
                method: "POST",
              }
        );

        const pending = new Array<Promise<unknown>>();

        const workerEnv = {
          ...env,
          AGENT: {
            get: () => ({ wake: hostedWake }),
            getByName: () => ({ wake: hostedWake }),
            idFromName: (name: string) => env.MAILBOX.idFromName(name),
            idFromString: (id: string) => env.MAILBOX.idFromString(id),
          },
          DID_DOCUMENTS: JSON.stringify(
            options.hideService === true
              ? [operatorDoc, otherDoc]
              : [operatorDoc, serviceDoc, otherDoc]
          ),
          HOSTED_AGENTS: JSON.stringify([
            bootstrap,
            serviceDid,
            issuerDispatch,
          ]),
          ISSUER:
            options.isolatedIssuer === true
              ? new Proxy(env.ISSUER, {
                  get: (_target, field) => {
                    if (field === "getByName") {
                      return (name: string) => env.ISSUER.getByName(name);
                    }

                    throw new Error(
                      `Unexpected Issuer namespace field: ${String(field)}`
                    );
                  },
                })
              : env.ISSUER,
          MAILBOX: mailboxes,
        };

        const startedAt = yield* Clock.currentTimeMillis;

        const response = yield* Effect.promise(() =>
          worker.fetch(
            request,
            options.bootstrap === true
              ? workerEnv
              : { ...workerEnv, NAME_STATE_VIEWS: "names" },
            options.noContext === true
              ? undefined
              : {
                  waitUntil: (job) => {
                    pending.push(job);
                  },
                }
          )
        );

        const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
        const flush = Effect.promise(() => Promise.all(pending));

        return { elapsed, flush, pending, response };
      });

      const grant = Effect.fn("Fixture.makeGrant")(function* makeGrant(
        correlationId: string
      ) {
        const now = yield* Clock.currentTimeMillis;

        const unsigned = {
          grant: {
            correlationId,
            expiresAt: now + 60_000,
            issuerCommit: bundle.commit,
            serviceDid,
          },
          keyId: `${operatorDid}#atproto`,
          operatorDid,
        };

        return {
          ...unsigned,
          signature: base64url(
            yield* sign(operatorKey, peerLookupArmBytes(unsigned))
          ),
        };
      });

      const arm = Effect.fn("Fixture.arm")(function* arm(
        correlationId: string
      ) {
        const signed = yield* grant(correlationId);
        const { response } = yield* call(armPeerLookupNsid, { input: signed });
        const raw = yield* Effect.promise(() => response.json());
        yield* check(
          response.status === 200 &&
            JSON.stringify(raw) === JSON.stringify(signed),
          "Arm should echo the exact installed signed grant"
        );
      });

      const read = (correlationId: string) =>
        call(readPeerLookupNsid, {
          query: new URLSearchParams({ correlationId }),
        }).pipe(Effect.flatMap(({ response }) => responseBody(response)));

      const negative = Effect.fn("Fixture.negative")(function* negative(
        did: string,
        correlationId?: string,
        options: {
          readonly caller?: typeof service;
          readonly kind?: string;
          readonly isolatedIssuer?: boolean;
        } = {}
      ) {
        const result = yield* call(Peer.Method.nsid, {
          caller: service,
          ...options,
          correlation: correlationId,
          query: new URLSearchParams({ did }),
        });

        const body = yield* responseBody(result.response.clone());
        const wire = yield* wireResponse(result.response);

        yield* check(
          result.response.status === 404 &&
            body.error === "NotRegistered" &&
            body.rows === undefined,
          "Peer lookup must be the same typed 404, without evidence"
        );

        return { ...result, wire };
      });

      const bootstrapControl = Effect.gen(function* bootstrapControl() {
        const bootstrapId = uuidV4Unsafe();
        const target = env.MAILBOX.getByName(bootstrap);
        const memoTarget = env.MAILBOX.getByName(memoCandidate);
        const signers = env.MAILBOX.getByName(serviceDid);
        const doc = yield* candidateDocument(bootstrap);
        const memoDoc = yield* candidateDocument(memoCandidate);

        yield* Effect.promise(() =>
          memoTarget.seedLookupDocument(JSON.stringify(memoDoc))
        );
        yield* Effect.promise(() =>
          target.seedLookupDocument(JSON.stringify(doc))
        );
        yield* Effect.promise(() =>
          signers.seedLookupDocument(JSON.stringify(serviceDoc))
        );
        yield* arm(bootstrapId);

        const prime = yield* call(Peer.Method.nsid, {
          bootstrap: true,
          caller: service,
          correlation: bootstrapId,
          query: new URLSearchParams({ did: bootstrap }),
        });

        yield* prime.flush;

        const bypass = yield* call(Peer.Method.nsid, {
          bootstrap: true,
          caller: service,
          correlation: bootstrapId,
          isolatedIssuer: true,
          kind: "fixedFixture",
          query: new URLSearchParams({ did: memoCandidate }),
        });

        yield* bypass.flush;
        const [bypassRow, freshRow] = (yield* read(bootstrapId)).rows ?? [];
        yield* check(
          prime.response.status === 200 &&
            bypass.response.status === 200 &&
            freshRow?.decision === "bootstrapBypass" &&
            freshRow.bootstrapMemo === "freshFetch" &&
            freshRow.wake === "none" &&
            calls.join(",") === [bootstrap, memoCandidate].join(",") &&
            bypassRow?.decision === "bootstrapBypass" &&
            bypassRow.bootstrapMemo === "memoTrue" &&
            bypassRow.dispatch === "attempted" &&
            bypassRow.wake === "none",
          `Isolated bootstrap memo must take the live dispatch branch: ${JSON.stringify({ bypassRow, calls, freshRow, status: [prime.response.status, bypass.response.status] })}`
        );

        const unarmed = yield* call(Peer.Method.nsid, {
          bootstrap: true,
          caller: service,
          query: new URLSearchParams({ did: bootstrap }),
        });

        yield* check(
          (yield* wireResponse(prime.response)) ===
            (yield* wireResponse(unarmed.response)),
          "Armed bootstrap 200 preserves status, headers and bytes"
        );
        const alarm = yield* Effect.promise(() => target.lookupAlarm());

        yield* check(
          alarm === null && wakes === 0,
          "Registered-document reads must not schedule a mailbox alarm or wake a hosted agent"
        );
        calls.length = 0;
      });

      const backfillControl = Effect.gen(function* backfillControl() {
        const id = uuidV4Unsafe();
        yield* arm(id);

        const result = yield* call(Peer.Method.nsid, {
          bootstrap: true,
          caller: service,
          correlation: id,
          hideService: true,
          query: new URLSearchParams({ did: serviceDid }),
        });

        yield* result.flush;

        const first = (yield* read(id)).rows?.[0];

        yield* check(
          result.response.status === 200 &&
            calls.join(",") === serviceDid &&
            first?.decision === "cachedDocument" &&
            first.dispatch === "attempted",
          "Candidate auth fallback and backfill dispatch are evidence, even when the peer document is cached"
        );

        calls.length = 0;
      });

      const frozenControl = Effect.fn("Fixture.frozenControl")(
        function* frozenControl(id: string, complete: typeof Body.Type) {
          const third = yield* negative(absent, id);
          yield* third.flush;
          const frozen = yield* read(id);

          yield* check(
            frozen.state === "complete" &&
              frozen.ignoredAfterComplete === 1 &&
              JSON.stringify(frozen.rows) === JSON.stringify(complete.rows),
            "A third lookup after completion increments the counter without changing the evidence"
          );
        }
      );

      const signedControls = Effect.gen(function* signedControls() {
        const id = uuidV4Unsafe();
        const signed = yield* grant(id);

        const wrongSignature = yield* call(armPeerLookupNsid, {
          input: { ...signed, signature: "A".repeat(86) },
        });

        const wrongCaller = yield* call(armPeerLookupNsid, {
          caller: other,
          input: signed,
        });

        const wrongCommit = yield* call(armPeerLookupNsid, {
          input: { ...signed, grant: { ...signed.grant, issuerCommit: "old" } },
        });

        const wrongKey = yield* call(armPeerLookupNsid, {
          input: { ...signed, keyId: `${operatorDid}#other` },
        });

        const expired = {
          ...signed,
          grant: { ...signed.grant, expiresAt: yield* Clock.currentTimeMillis },
        };

        const expiredGrant = yield* call(armPeerLookupNsid, {
          input: {
            ...expired,
            signature: base64url(
              yield* sign(operatorKey, peerLookupArmBytes(expired))
            ),
          },
        });

        yield* check(
          wrongSignature.response.status === 403 &&
            wrongCaller.response.status === 403 &&
            wrongKey.response.status === 403 &&
            wrongCommit.response.status === 400 &&
            expiredGrant.response.status === 400,
          "Arm requires a valid unexpired operator grant for this exact commit and authentication key"
        );
        yield* arm(id);

        const wrongRead = yield* call(readPeerLookupNsid, {
          caller: service,
          query: new URLSearchParams({ correlationId: id }),
        });

        const wrongService = yield* negative(absent, id, { caller: other });
        const unknown = yield* negative(absent, uuidV4Unsafe());
        const baseline = yield* negative(absent);
        const malformed = yield* negative(absent, id, { kind: "bad-kind" });
        yield* unknown.flush;
        yield* wrongService.flush;
        yield* check(
          wrongRead.response.status === 403 &&
            baseline.pending.length === 0 &&
            malformed.pending.length === 0 &&
            baseline.wire === malformed.wire &&
            baseline.wire === unknown.wire &&
            (yield* read(id)).rows?.length === 0,
          "Unknown arm, wrong service, no header, and malformed kind preserve the typed 404 and create no slots"
        );

        const fresh = yield* negative(absent, id);
        yield* fresh.flush;
        const fixed = yield* negative(absent, id, { kind: "fixedFixture" });
        yield* fixed.flush;
        const complete = yield* read(id);
        yield* check(
          fresh.wire === baseline.wire && fixed.wire === baseline.wire,
          "Armed status, headers and body bytes must match the unarmed response"
        );
        yield* check(
          complete.state === "complete" &&
            complete.rows?.length === 2 &&
            complete.rows[0]?.kind === "fixedFixture" &&
            complete.rows[1]?.kind === "freshProbe" &&
            complete.rows.every(
              (row) =>
                row.did === absent &&
                row.correlationId === id &&
                row.completedAt > 0 &&
                row.decision === "issuerNegative" &&
                row.dispatch === "none" &&
                row.wake === "none" &&
                row.issuerCommit === bundle.commit &&
                row.bootstrapMemo === "memoInfinite"
            ),
          "Both completed negative slots must explicitly deny dispatch and wake"
        );

        yield* frozenControl(id, complete);

        const close = yield* call(closePeerLookupNsid, {
          input: { correlationId: id },
        });

        const afterClose = yield* negative(absent, id);
        yield* afterClose.flush;

        yield* check(
          (yield* responseBody(close.response)).state === "complete" &&
            (yield* read(id)).state === "complete",
          "Close returns completed evidence and no longer permits writes"
        );
      });

      const discardControls = Effect.gen(function* discardControls() {
        const id = uuidV4Unsafe();
        yield* arm(id);

        const duplicate = yield* call(Peer.Method.nsid, {
          caller: service,
          correlation: id,
          query: new URLSearchParams([
            ["did", absent],
            ["did", workerDispatch],
          ]),
        });

        yield* check(
          (yield* responseBody(duplicate.response)).error ===
            "DuplicatePeerLookupDid" && duplicate.pending.length === 0,
          "Duplicate tagged DID parameters are a named refusal without a receipt"
        );

        const evidence = yield* negative(absent, id);
        yield* evidence.flush;

        const discard = (
          correlationId: string,
          force = false,
          caller = operator
        ) =>
          call(discardPeerLookupNsid, {
            caller,
            input: { correlationId, force },
          });

        const unauthorized = yield* discard(id, true, service);
        const unread = yield* discard(id);

        yield* check(
          unauthorized.response.status === 403 &&
            unread.response.status === 409 &&
            (yield* responseBody(unread.response)).error === "PeerLookupUnread",
          "Discard refuses non-operators and unread evidence by default"
        );

        yield* check(
          (yield* read(id)).rows?.length === 1,
          "Refused discard preserved the receipt"
        );

        const afterRead = yield* discard(id);
        const forceId = uuidV4Unsafe();
        yield* arm(forceId);
        const forced = yield* discard(forceId, true);

        yield* check(
          afterRead.response.status === 204 &&
            forced.response.status === 204 &&
            (yield* read(id)).error === "NotFound" &&
            (yield* read(forceId)).error === "NotFound",
          "Read evidence and explicitly forced unread windows both disappear"
        );
      });

      const compatibilityControls = Effect.gen(
        function* compatibilityControls() {
          const cached = "did:web:bare-cached.example.invalid";
          const cachedDoc = yield* candidateDocument(cached);

          yield* Effect.promise(() =>
            issuer.cacheDirectoryDocument(JSON.stringify(cachedDoc))
          );
          yield* Effect.promise(() =>
            env.MAILBOX.getByName(serviceDid).seedLookupDocument(
              JSON.stringify(serviceDoc)
            )
          );

          const missingDoc = yield* candidateDocument(missingMailboxObserver);
          yield* Effect.promise(() =>
            env.MAILBOX.getByName(missingMailboxObserver).seedLookupDocument(
              JSON.stringify(missingDoc)
            )
          );

          for (const [query, bootstrapMode, status] of [
            [new URLSearchParams({ did: absent }), false, 404],
            [new URLSearchParams({ did: unavailable }), false, 503],
            [new URLSearchParams({ did: serviceDid }), false, 200],
            [new URLSearchParams({ did: cached }), false, 200],
            [new URLSearchParams({ did: missingMailboxObserver }), true, 200],
            [
              new URLSearchParams([
                ["did", absent],
                ["did", workerDispatch],
              ]),
              false,
              null,
            ],
          ] as const) {
            const options = {
              bootstrap: bootstrapMode,
              caller: service,
              query,
            };

            const ordinary = yield* call(Peer.Method.nsid, options);

            const tagged = yield* call(Peer.Method.nsid, {
              ...options,
              correlation: uuidV4Unsafe(),
            });

            const wire = yield* wireResponse(ordinary.response);
            const observedWire = yield* wireResponse(tagged.response);

            yield* check(
              (status === null || ordinary.response.status === status) &&
                wire === observedWire &&
                tagged.pending.length === 0,
              `An unmatched tag must preserve the exact ordinary response for ${query.toString()}`
            );
          }

          const missingId = uuidV4Unsafe();
          yield* arm(missingId);

          const options = {
            bootstrap: true,
            caller: service,
            query: new URLSearchParams({ did: missingMailboxObserver }),
          };

          const plain = yield* call(Peer.Method.nsid, options);

          const degraded = yield* call(Peer.Method.nsid, {
            ...options,
            correlation: missingId,
          });

          const wire = yield* wireResponse(plain.response);
          const degradedWire = yield* wireResponse(degraded.response);

          yield* degraded.flush;
          yield* check(
            wire === degradedWire &&
              degraded.response.status === 200 &&
              (yield* read(missingId)).reason === "unobservedBranch",
            "Missing Mailbox observation RPC falls back to the ordinary successful lookup without evidence"
          );

          yield* Effect.promise(() =>
            issuer.cacheDirectoryDocument(JSON.stringify(serviceDoc))
          );
          calls.length = 0;

          const signerId = uuidV4Unsafe();
          yield* arm(signerId);

          for (const kind of ["freshProbe", "fixedFixture"] as const) {
            const response = yield* call(Peer.Method.nsid, {
              caller: service,
              correlation: signerId,
              hideService: true,
              kind,
              query: new URLSearchParams({ did: absent }),
            });

            yield* response.flush;
            yield* check(
              response.response.status === 404,
              "Nonconfigured signer should still receive the ordinary typed miss"
            );
          }

          const observedSigner = yield* read(signerId);

          yield* check(
            calls.length === 2 &&
              calls.every((did) => did === serviceDid) &&
              observedSigner.state === "complete" &&
              observedSigner.rows?.every(
                ({ dispatch, wake }) => dispatch === "none" && wake === "none"
              ) === true,
            "Both authenticated requests read their own signer mailbox but do not touch the candidate"
          );
          calls.length = 0;
        }
      );

      const failureControls = Effect.gen(function* failureControls() {
        for (const did of [
          missingReach,
          unknownMailboxId,
          "did:web:missing-bootstrap-observer.example.invalid",
        ]) {
          const missingId = uuidV4Unsafe();
          yield* arm(missingId);

          const options = {
            isolatedIssuer:
              did === "did:web:missing-bootstrap-observer.example.invalid",
          };

          const ordinary = yield* negative(did, undefined, options);
          const missing = yield* negative(did, missingId, options);

          yield* missing.flush;
          yield* check(
            ordinary.wire === missing.wire &&
              (yield* read(missingId)).reason === "unobservedBranch",
            "A missing Issuer method or unattributed Mailbox ID cannot change the wire or complete evidence"
          );
        }

        const concurrentId = uuidV4Unsafe();
        yield* arm(concurrentId);

        const reserve = () =>
          Effect.promise(() =>
            issuer.reservePeerLookup(
              { correlationId: concurrentId, kind: "freshProbe", serviceDid },
              bundle.commit
            )
          );

        const permits = yield* Effect.all([reserve(), reserve()], {
          concurrency: "unbounded",
        });

        const concurrent = yield* read(concurrentId);

        yield* check(
          permits.filter((permit) => permit !== null).length === 1 &&
            concurrent.state === "invalid" &&
            concurrent.reason === "duplicateSlot",
          "Concurrent requests for the same slot can issue only one permit and invalidate the window"
        );

        {
          const did = rejected;
          const faultId = uuidV4Unsafe();
          yield* arm(faultId);

          const first = yield* negative(absent, faultId, {
            kind: "fixedFixture",
          });

          yield* first.flush;
          const result = yield* negative(did, faultId);
          yield* check(
            result.pending.length === 1 && result.elapsed < receiptAckMillis,
            "Receipt runs in waitUntil, not in the response effect"
          );
          yield* result.flush;
          const fault = yield* read(faultId);
          yield* check(
            fault.state === "inconclusive" &&
              fault.reason === "writeUnacknowledged" &&
              fault.rows?.length === 1,
            `Receipt fault for ${did} must prevent a pass`
          );
          const retry = yield* negative(did, faultId);
          yield* retry.flush;
          yield* check(
            (yield* read(faultId)).rows?.length === fault.rows?.length,
            "A terminal fault does not issue another permit"
          );
        }

        yield* check(
          calls.length === 0,
          "The negative and operator paths must not dispatch a candidate mailbox"
        );
        const raceId = uuidV4Unsafe();
        const raceDoc = yield* candidateDocument(raced);
        yield* Effect.promise(() =>
          env.MAILBOX.getByName(raced).seedLookupDocument(
            JSON.stringify(raceDoc)
          )
        );
        yield* arm(raceId);

        const race = yield* call(Peer.Method.nsid, {
          caller: service,
          correlation: raceId,
          query: new URLSearchParams({ did: raced }),
        });

        yield* race.flush;
        const raceWindow = yield* read(raceId);
        yield* check(
          race.response.status === 200 &&
            calls.join(",") === raced &&
            raceWindow.state === "inconclusive" &&
            raceWindow.reason === "issuerPositive" &&
            raceWindow.dispatch === "attempted" &&
            raceWindow.rows?.length === 0,
          "Issuer-positive race stays a successful lookup but cannot produce evidence"
        );
      });

      const failedDirectoryControl = Effect.gen(
        function* failedDirectoryControl() {
          const id = uuidV4Unsafe();
          yield* arm(id);
          const query = new URLSearchParams({ did: unavailable });

          const plain = yield* call(Peer.Method.nsid, {
            caller: service,
            query,
          });

          const observed = yield* call(Peer.Method.nsid, {
            caller: service,
            correlation: id,
            query,
          });

          const plainWire = yield* wireResponse(plain.response);
          const observedWire = yield* wireResponse(observed.response);
          yield* observed.flush;

          yield* check(
            plain.response.status === 503 &&
              plainWire === observedWire &&
              (yield* read(id)).reason === "unobservedBranch",
            "A directory failure stays the ordinary 503 and cannot produce a negative receipt"
          );
        }
      );

      const armControls = Effect.gen(function* armControls() {
        const id = uuidV4Unsafe();
        const signed = yield* grant(id);

        const far = {
          ...signed,
          grant: {
            ...signed.grant,
            expiresAt: (yield* Clock.currentTimeMillis) + 31 * 60_000,
          },
        };

        const farResponse = yield* call(armPeerLookupNsid, {
          input: {
            ...far,
            signature: base64url(
              yield* sign(operatorKey, peerLookupArmBytes(far))
            ),
          },
        });

        const noContext = yield* call(armPeerLookupNsid, {
          input: signed,
          noContext: true,
        });

        const unsupported = yield* call(armPeerLookupNsid, {
          caller: unsupportedOperator,
          input: signed,
        });

        yield* arm(id);
        const duplicate = yield* call(armPeerLookupNsid, { input: signed });

        yield* check(
          (yield* responseBody(farResponse.response)).error ===
            "InvalidArmExpiry" &&
            (yield* responseBody(noContext.response)).error ===
              "EvidenceContextMissing" &&
            (yield* responseBody(unsupported.response)).error ===
              "UnsupportedOperatorDid" &&
            duplicate.response.status === 409,
          "Operator wire refuses a far expiry, missing context, unsupported DID method, and duplicate arm"
        );
      });

      const branchControls = Effect.gen(function* branchControls() {
        const cached = "did:web:cached.example.invalid";
        const cachedDoc = yield* candidateDocument(cached);
        yield* Effect.promise(() =>
          issuer.cacheDirectoryDocument(JSON.stringify(cachedDoc))
        );

        for (const [did, decision, status, dispatch] of [
          [serviceDid, "configured", 200, "none"],
          [cached, "cachedDocument", 200, "none"],

          [issuerDispatch, "issuerNegative", 404, "attempted"],
          [workerDispatch, "issuerNegative", 404, "attempted"],
          [
            "did:web:transitive-dispatch.example.invalid",
            "issuerNegative",
            404,
            "attempted",
          ],
          [
            "did:web:worker-id-dispatch.example.invalid",
            "issuerNegative",
            404,
            "attempted",
          ],
          [
            "did:web:worker-string-id-dispatch.example.invalid",
            "issuerNegative",
            404,
            "attempted",
          ],
          [agentDispatch, "issuerNegative", 404, "none"],
          [issuerBootstrapDispatch, "issuerNegative", 404, "attempted"],
          [
            "did:web:issuer-document-dispatch.example.invalid",
            "issuerNegative",
            404,
            "attempted",
          ],
        ] as const) {
          const id = uuidV4Unsafe();
          yield* arm(id);

          const result = yield* call(Peer.Method.nsid, {
            caller: service,
            correlation: id,
            isolatedIssuer: did === issuerBootstrapDispatch,
            query: new URLSearchParams({ did }),
          });

          yield* result.flush;
          const row = (yield* read(id)).rows?.[0];

          if (status === 200) {
            const ordinary = yield* call(Peer.Method.nsid, {
              caller: service,
              query: new URLSearchParams({ did }),
            });

            yield* check(
              (yield* wireResponse(result.response)) ===
                (yield* wireResponse(ordinary.response)),
              `Armed ${decision} 200 preserves status, headers and bytes`
            );
          }

          yield* check(
            result.response.status === status &&
              row?.decision === decision &&
              row.dispatch === dispatch &&
              row.wake === (did === agentDispatch ? "attempted" : "none"),
            `Wire and branch evidence differ: ${JSON.stringify({ decision, did, row, status: result.response.status })}`
          );
        }
      });

      const acknowledgementControls = Effect.gen(
        function* acknowledgementControls() {
          for (const prefix of ["confirm-error-", "lost-invalidation-"]) {
            const id = prefix + uuidV4Unsafe();
            yield* arm(id);
            const fixed = yield* negative(absent, id, { kind: "fixedFixture" });
            yield* fixed.flush;

            const fresh = yield* negative(
              prefix === "lost-invalidation-" ? lostWrite : absent,
              id
            );

            yield* fresh.flush;
            const stale = yield* read(id);
            yield* check(
              stale.state !== "complete" &&
                stale.outstanding?.includes("freshProbe") === true &&
                stale.rows?.length ===
                  (prefix === "lost-invalidation-" ? 1 : 2),
              "A lost write or ambiguous confirm is not proof, even with a durable provisional row"
            );

            if (prefix === "lost-invalidation-") {
              const now = yield* Clock.currentTimeMillis;
              yield* Effect.promise(() => issuer.ageLookupReservation(id, now));
              const retry = yield* negative(absent, id);
              yield* retry.flush;
            }

            const terminal = yield* read(id);
            yield* check(
              terminal.state === "inconclusive" &&
                terminal.reason === "writeUnacknowledged",
              "A clean retry or late confirmation cannot heal a reserved slot"
            );
          }
        }
      );

      const captureFailureControls = Effect.gen(
        function* captureFailureControls() {
          const baseline = yield* negative(absent);

          for (const prefix of [
            "arm-error-",
            "arm-timeout-",
            "reserve-error-",
          ]) {
            const id = prefix + uuidV4Unsafe();
            yield* arm(id);
            const failed = yield* negative(absent, id);

            const held = yield* Effect.promise(() => issuer.holdsArmCheck(id));

            yield* failed.flush;

            const expected =
              prefix === "reserve-error-" ? "reserveFailed" : "armCheckFailed";

            const retry = yield* negative(absent, id);
            yield* retry.flush;
            const state = yield* read(id);

            const broken = Object.entries({
              "the failed lookup keeps the wire": failed.wire === baseline.wire,
              "the reply does not wait for a stuck arm check":
                held === (prefix === "arm-timeout-"),
              "the retry keeps the wire": retry.wire === baseline.wire,
              "the window gathers no rows": state.rows?.length === 0,
              "the window is inconclusive": state.state === "inconclusive",
              [`the window blames ${expected}`]: state.reason === expected,
            }).flatMap(([claim, holds]) => (holds ? [] : [claim]));

            yield* check(
              broken.length === 0,
              `Failed admission ${prefix}: not true that ${broken.join("; ")} (window ${state.state}, ${state.reason}, ${state.rows?.length} rows)`
            );
          }
        }
      );

      const permitControls = Effect.gen(function* permitControls() {
        const corruptId = uuidV4Unsafe();
        yield* arm(corruptId);
        yield* Effect.promise(() => issuer.corruptLookupWindow(corruptId));
        const corrupt = yield* negative(absent, corruptId);
        yield* corrupt.flush;
        yield* check(
          (yield* read(corruptId)).error === "PeerLookupCorrupt",
          "Corrupt window reads have a named operator error"
        );

        const slowId = `slow-reservation-${uuidV4Unsafe()}`;
        yield* arm(slowId);
        const slow = yield* negative(absent, slowId);
        yield* check(
          slow.response.status === 404 && slow.pending.length === 1,
          "The wire lookup returns while the reservation is blocked on the Issuer latch"
        );

        const stagedId = uuidV4Unsafe();
        yield* arm(stagedId);
        const stagedResult = yield* negative(delayed, stagedId);
        yield* Effect.promise(() => issuer.awaitStagedFixture());
        const duringStage = yield* read(stagedId);
        yield* check(
          duringStage.rows?.[0]?.confirmed === false &&
            duringStage.state === "pending",
          "An operator reading during a staged write sees an explicitly unconfirmed row"
        );

        yield* Effect.promise(() => issuer.releaseLookupFixtures());
        yield* slow.flush;
        yield* stagedResult.flush;
        yield* check(
          (yield* read(stagedId)).rows?.[0]?.confirmed === true,
          "The same staged row becomes confirmed once it is sealed"
        );

        const mixedId = uuidV4Unsafe();
        yield* arm(mixedId);

        const mixed = yield* Effect.promise(() =>
          issuer.reservePeerLookup(
            { correlationId: mixedId, kind: "freshProbe", serviceDid },
            "wrong-commit"
          )
        );

        const state = yield* read(mixedId);

        yield* check(
          mixed === null &&
            state.state === "inconclusive" &&
            state.reason === "commitMismatch",
          "Mixed worker and Issuer commits are visible and fail closed"
        );
      });

      yield* bootstrapControl;
      yield* backfillControl;
      yield* signedControls;
      yield* discardControls;
      yield* compatibilityControls;
      yield* armControls;
      yield* failureControls;
      yield* branchControls;
      yield* failedDirectoryControl;
      yield* acknowledgementControls;
      yield* captureFailureControls;
      yield* permitControls;
    }),
    Effect.runPromise
  ),
};
