/* oxlint-disable typescript/promise-function-async -- Durable Object RPC and lazy Promise adapters return runtime promises. */
import { sign } from "@rat-king/envelope/envelope";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import { Clock, Effect, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { flow } from "effect/Function";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { base64url, serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import { Issuer as LiveIssuer } from "../../src/issuer-object.ts";
import {
  armPeerLookupNsid,
  closePeerLookupNsid,
  peerLookupArmBytes,
  readPeerLookupNsid,
  receiptAckMillis,
} from "../../src/peer-lookup-evidence.ts";
import type {
  PeerLookupClaimValue,
  PeerLookupPermit,
  ReceiptDraft,
} from "../../src/peer-lookup-evidence.ts";
import { fetchRequest } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";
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

const raced = "did:web:race.example.invalid";

export class Issuer extends LiveIssuer {
  override stagePeerLookupReceipt(permit: PeerLookupPermit, row: ReceiptDraft) {
    const stage = () => super.stagePeerLookupReceipt(permit, row);

    return Effect.runPromise(
      Effect.gen(function* forceWrite() {
        if (row.did === rejected) {
          return yield* new TestFailure({
            message: "Forced receipt write failure",
          });
        }

        const staged = yield* Effect.promise(stage);

        if (row.did === delayed) {
          yield* Effect.sleep(receiptAckMillis + 150);
        }

        return staged;
      })
    );
  }

  override directoryPeerState(
    did: string,
    configured?: string,
    claim?: PeerLookupClaimValue
  ) {
    const readPeerState = () =>
      super.directoryPeerState(did, configured, claim);

    return Effect.runPromise(
      Effect.gen({ self: this }, function* raceRegistration() {
        const state = yield* Effect.promise(readPeerState);

        if (did === raced) {
          const next = yield* candidateDocument(did);
          yield* Effect.promise(() =>
            this.cacheDirectoryDocument(JSON.stringify(next))
          );
        }

        return state;
      })
    );
  }
}

const check = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

const Body = Schema.Struct({
  dispatch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rows: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        bootstrapMemo: Schema.NullOr(Schema.String),
        decision: Schema.String,
        did: Schema.String,
        dispatch: Schema.String,
        issuerCommit: Schema.String,
        wake: Schema.String,
      })
    )
  ),
  state: Schema.optionalKey(Schema.String),
});

const responseBody = (response: Response) =>
  Effect.promise(() => response.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Body))
  );

export default {
  test: flow(
    Effect.fn("Fixture.peerLookupReceipts")(function* peerLookupReceipts(
      ...[, env]: readonly [controller: unknown, env: Bindings]
    ) {
      const operator = yield* identity(operatorDid);
      const operatorKey = yield* importSigning(operator);
      const service = yield* identity(serviceDid);
      const other = yield* identity(otherDid);
      const operatorDoc = yield* document(operator);
      const serviceDoc = yield* document(service);
      const otherDoc = yield* document(other);
      const calls: string[] = [];

      const mailboxes = new Proxy(env.MAILBOX, {
        get(target, field) {
          if (field === "getByName") {
            return (did: string) => {
              calls.push(did);

              return target.getByName(did);
            };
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
          readonly correlation?: string;
          readonly kind?: "fixedFixture" | "freshProbe";
          readonly bootstrap?: boolean;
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
          DID_DOCUMENTS: JSON.stringify([operatorDoc, serviceDoc, otherDoc]),
          MAILBOX: mailboxes,
        };

        const startedAt = yield* Clock.currentTimeMillis;

        const response = yield* fetchRequest(
          request,
          options.bootstrap === true
            ? workerEnv
            : { ...workerEnv, NAME_STATE_VIEWS: "names" },
          {
            waitUntil: (job) => {
              pending.push(job);
            },
          }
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
            issuerCommit: "fixture",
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
        correlationId: string,
        options: {
          readonly caller?: typeof service;
          readonly kind?: "fixedFixture" | "freshProbe";
        } = {}
      ) {
        const result = yield* call(Peer.Method.nsid, {
          caller: service,
          ...options,
          correlation: correlationId,
          query: new URLSearchParams({ did }),
        });

        const body = yield* responseBody(result.response);
        yield* check(
          result.response.status === 404 &&
            body.error === "NotRegistered" &&
            body.rows === undefined,
          "Peer lookup must be the same typed 404, without evidence"
        );

        return result;
      });

      const bootstrapControl = Effect.gen(function* bootstrapControl() {
        const bootstrapId = uuidV4Unsafe();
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
          kind: "fixedFixture",
          query: new URLSearchParams({ did: bootstrap }),
        });

        yield* bypass.flush;
        const [bypassRow, freshRow] = (yield* read(bootstrapId)).rows ?? [];
        yield* check(
          prime.response.status === 200 &&
            bypass.response.status === 200 &&
            freshRow?.bootstrapMemo === "freshFetch" &&
            calls.join(",") === [bootstrap, bootstrap].join(",") &&
            bypassRow?.decision === "bootstrapBypass" &&
            bypassRow.bootstrapMemo === "memoTrue" &&
            bypassRow.dispatch === "attempted" &&
            bypassRow.wake === "none",
          "Isolated bootstrap memo must take the live dispatch branch"
        );
        calls.length = 0;
      });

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
        const noArm = yield* negative(absent, uuidV4Unsafe());
        yield* check(
          wrongRead.response.status === 403 &&
            wrongService.pending.length === 0 &&
            noArm.pending.length === 0 &&
            (yield* read(id)).rows?.length === 0,
          "Wrong operator, wrong service, and unknown arm cannot expose or create evidence"
        );

        const fresh = yield* negative(absent, id);
        yield* fresh.flush;
        const fixed = yield* negative(absent, id, { kind: "fixedFixture" });
        yield* fixed.flush;
        const complete = yield* read(id);
        yield* check(
          complete.state === "complete" &&
            complete.rows?.length === 2 &&
            complete.rows.every(
              (row) =>
                row.did === absent &&
                row.decision === "issuerNegative" &&
                row.dispatch === "none" &&
                row.wake === "none" &&
                row.issuerCommit === "fixture" &&
                row.bootstrapMemo === "memoInfinite"
            ),
          "Both completed negative slots must explicitly deny dispatch and wake"
        );

        const close = yield* call(closePeerLookupNsid, {
          input: { correlationId: id },
        });

        yield* check(
          (yield* responseBody(close.response)).state === "complete" &&
            (yield* negative(absent, id)).pending.length === 0,
          "Close returns completed evidence and no longer permits writes"
        );
      });

      const failureControls = Effect.gen(function* failureControls() {
        for (const did of [rejected, delayed]) {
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
              fault.rows?.length === (did === delayed ? 2 : 1),
            `Receipt fault for ${did} must prevent a pass`
          );
          yield* check(
            (yield* negative(did, faultId)).pending.length === 0,
            "A terminal fault does not issue another permit"
          );
        }

        yield* check(
          calls.length === 0,
          "The negative and operator paths must not dispatch a candidate mailbox"
        );
        const raceId = uuidV4Unsafe();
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

      yield* bootstrapControl;
      yield* signedControls;
      yield* failureControls;
    }),
    Effect.runPromise
  ),
};
