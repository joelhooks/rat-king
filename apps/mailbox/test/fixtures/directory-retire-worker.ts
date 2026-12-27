import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as ListRetired from "@rat-king/lexicon/identity.listRetired";
import * as Resolve from "@rat-king/lexicon/identity.resolveRecipient";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import * as SetSuccessor from "@rat-king/lexicon/identity.setSuccessor";
import * as Unretire from "@rat-king/lexicon/identity.unretireName";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { Clock, DateTime, Effect, Equal, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { constant, flow } from "effect/Function";
import { HttpClient } from "effect/http";

import { serviceToken } from "../../../../packages/mailbox-client/src/auth.ts";
import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import type { Bindings } from "../../src/bindings.ts";
import { issuerInstance } from "../../src/issuer-object.ts";
import worker from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer, Mailbox } from "../../src/worker.ts";

const requireEqual = (actual: Schema.Json, expected: Schema.Json) =>
  Equal.equals(actual, expected)
    ? Effect.void
    : Effect.fail(
        new TestFailure({
          message: `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        })
      );

export default {
  test: flow(
    Effect.fn("Fixture.retireInWorkerd")(function* retireInWorkerd(
      ...[, env]: readonly [controller: unknown, env: Bindings]
    ) {
      const issuer = env.ISSUER?.getByName(issuerInstance);

      if (issuer === undefined) {
        return yield* new TestFailure({
          message: "Fixture issuer binding missing",
        });
      }

      const operator = yield* identity("did:web:operator.example.invalid");

      const name = "cliproxy-owner.muster";
      const next = "fitness-owner.muster";
      const alternate = "alternate-owner.muster";

      const subject = yield* identity(`did:web:${name}.ratking-fleet.invalid`);

      const successor = yield* identity(
        `did:web:${next}.pi.ratking-fleet.invalid`
      );

      const other = yield* identity(
        `did:web:${alternate}.pi.ratking-fleet.invalid`
      );

      const subjectDocument = yield* document(subject);
      const successorDocument = yield* document(successor);

      const operatorDocument = yield* document(operator);

      const call = Effect.fn("Fixture.call")(function* call(
        nsid: string,
        options: {
          readonly query?: URLSearchParams;
          readonly input?: Schema.Json;
          readonly caller?: typeof subject;
          readonly views?: "projected" | "names" | "names,retired,snapshot";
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
        url.search = options.query?.toString() ?? "";

        const headers = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };

        const request = new Request(
          url,
          options.input === undefined
            ? { headers }
            : { body: JSON.stringify(options.input), headers, method: "POST" }
        );

        const workerEnv = {
          ...env,
          DID_DOCUMENTS: JSON.stringify(
            caller === subject
              ? [operatorDocument, subjectDocument]
              : [operatorDocument]
          ),
        };

        if (options.views !== undefined) {
          Object.assign(workerEnv, { NAME_STATE_VIEWS: options.views });
        }

        const response = yield* Effect.promise(
          constant(worker.fetch(request, workerEnv))
        );

        const body = yield* Effect.promise(constant(response.json())).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
        );

        return { body, status: response.status };
      });

      const unknown = yield* call(Retire.Method.nsid, {
        input: { name: "missing-owner.muster" },
      });

      yield* requireEqual(unknown.status, 404);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ error: Schema.String })
        )(unknown.body)).error,
        "NameNotFound"
      );

      yield* requireEqual(
        yield* Effect.promise(
          constant(
            issuer.backfillDirectoryDocument(
              JSON.stringify(subjectDocument),
              true,
              subject.did
            )
          )
        ),
        "backfilled"
      );

      yield* Effect.promise(
        constant(
          issuer.cacheDirectoryDocument(JSON.stringify(operatorDocument))
        )
      );

      const otherDocument = yield* document(other);

      yield* Effect.promise(
        constant(issuer.cacheDirectoryDocument(JSON.stringify(otherDocument)))
      );

      for (const target of [
        operatorDocument,
        successorDocument,
        otherDocument,
      ]) {
        const mailbox = env.MAILBOX.getByName(target.id);

        yield* requireEqual(
          yield* Effect.promise(
            constant(mailbox.storeDocument(JSON.stringify(target)))
          ),
          "stored"
        );
      }

      const query = new URLSearchParams({ did: subject.did });
      const bootstrap = yield* call(Peer.Method.nsid, { query });

      const literal = yield* call(Peer.Method.nsid, {
        query,
        views: "projected",
      });

      const partial = yield* call(Peer.Method.nsid, { query, views: "names" });

      const stillBootstrap = yield* call(Peer.Method.nsid, { query });
      const views = "names,retired,snapshot";

      yield* requireEqual(
        (yield* call(ListNames.Method.nsid, { views })).status,
        200
      );

      const degraded = yield* call(Peer.Method.nsid, { query });

      for (const [response, mode] of [
        [bootstrap, "bootstrap"],
        [literal, "degraded"],
        [partial, "projected"],
        [stillBootstrap, "bootstrap"],
        [degraded, "degraded"],
      ] as const) {
        yield* requireEqual(response.status, 200);

        const peer = yield* Schema.decodeUnknownEffect(Peer.Output)(
          response.body
        );

        yield* requireEqual(peer.directory ?? null, mode);
      }

      const input = { name, successor: next };

      const forbidden = {
        body: { error: "Forbidden", message: "Forbidden" },
        status: 403,
      };

      for (const method of [
        Retire.Method,
        Unretire.Method,
        SetSuccessor.Method,
      ]) {
        yield* requireEqual(
          yield* call(method.nsid, {
            caller: subject,
            input: method.nsid === Unretire.Method.nsid ? { name } : input,
          }),
          forbidden
        );
      }

      const cell = env.MAILBOX.getByName(subject.did);

      const expiresAt = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 120_000)
      );

      const leaseJson = yield* Effect.promise(
        constant(
          cell.acquireLease(
            JSON.stringify({
              did: subject.did,
              expiresAt,
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: "fixture",
              },
            })
          )
        )
      );

      const { leaseId, generation } = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Lease.Main)
      )(leaseJson);

      const held = yield* call(Retire.Method.nsid, { input });
      yield* requireEqual(held.status, 409);
      yield* requireEqual(
        yield* Schema.decodeUnknownEffect(
          Schema.Struct({ error: Schema.String })
        )(held.body),
        { error: "LeaseLive" }
      );
      yield* Effect.promise(
        constant(
          cell.releaseLease(
            JSON.stringify({ did: subject.did, generation, leaseId })
          )
        )
      );

      const retired = yield* call(Retire.Method.nsid, { input });
      yield* requireEqual(retired.status, 200);
      yield* requireEqual(yield* call(Retire.Method.nsid, { input }), retired);

      const list = yield* call(ListNames.Method.nsid, { views });
      yield* requireEqual(list.status, 200);

      const names = yield* Schema.decodeUnknownEffect(ListNames.Output)(
        list.body
      );

      yield* requireEqual(
        names.names.some((row) => row.name === input.name),
        false
      );

      const index = yield* call(ListRetired.Method.nsid, { views });

      yield* requireEqual(index.status, 200);

      const listed = yield* Schema.decodeUnknownEffect(ListRetired.Output)(
        index.body
      );

      yield* requireEqual(
        listed.retired.map((row) => [row.did, row.name, row.successor ?? null]),
        [[subject.did, input.name, input.successor]]
      );

      const peer = yield* call(Peer.Method.nsid, { query });
      yield* requireEqual(peer.status, 200);

      const peerDocument = yield* Schema.decodeUnknownEffect(Peer.Output)(
        peer.body
      );

      yield* requireEqual(peerDocument.document.id, subject.did);
      yield* requireEqual(peerDocument.retired?.successor ?? null, next);

      const sender = yield* prepare({
        endpoint: "https://mail.example.invalid",
        own: yield* ownIdentity(operator),
        peers: [subjectDocument, otherDocument],
        serviceDid: env.SERVICE_DID,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("fixture must never dial HTTP"))
        )
      );

      const envelope = yield* sender.seal(subject.did, "after retirement");

      const send = yield* call(Send.Method.nsid, {
        input: yield* Schema.encodeUnknownEffect(Send.Input)({
          envelope,
          wakeReason: "to",
          woke: false,
        }),
        views,
      });

      const resolved = yield* call(Resolve.Method.nsid, {
        query: new URLSearchParams({ name: input.name }),
      });

      const Refusal = Schema.Struct({
        error: Schema.String,
        message: Schema.String,
      });

      for (const result of [send, resolved]) {
        const refusal = yield* Schema.decodeUnknownEffect(Refusal)(result.body);

        yield* requireEqual(result.status, 410);
        yield* requireEqual(refusal.error, "Retired");
        yield* requireEqual(refusal.message.includes(input.successor), true);
      }

      const replaced = yield* call(Retire.Method.nsid, {
        input: { name, successor: alternate },
      });

      yield* requireEqual(replaced.status, 200);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Retire.Output)(replaced.body))
          .successor ?? null,
        alternate
      );

      const repointed = yield* call(SetSuccessor.Method.nsid, { input });
      yield* requireEqual(repointed.status, 200);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(SetSuccessor.Output)(repointed.body))
          .successor ?? null,
        next
      );

      const closed = yield* call(Retire.Method.nsid, { input: { name } });
      yield* requireEqual(closed.status, 200);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Retire.Output)(closed.body))
          .successor ?? null,
        null
      );

      const undo = yield* call(Unretire.Method.nsid, { input: { name } });
      yield* requireEqual(undo.status, 200);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Unretire.Output)(undo.body)).cleared,
        true
      );
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(ListRetired.Output)(
          (yield* call(ListRetired.Method.nsid, { views })).body
        )).retired.length,
        0
      );
      const restored = yield* call(Peer.Method.nsid, { query });
      yield* requireEqual(restored.status, 200);
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Peer.Output)(restored.body))
          .retired === undefined,
        true
      );

      const restoredName = yield* call(Resolve.Method.nsid, {
        query: new URLSearchParams({ name }),
      });

      yield* requireEqual(restoredName.status, 200);

      const letter = yield* call(Send.Method.nsid, {
        input: yield* Schema.encodeUnknownEffect(Send.Input)({
          envelope: yield* sender.seal(other.did, "before retirement"),
          wakeReason: "to",
          woke: false,
        }),
        views,
      });

      yield* requireEqual(letter.status, 200);

      const left = yield* call(Retire.Method.nsid, {
        input: { name: alternate },
      });

      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ unread: Schema.Json })
        )(left.body)).unread,
        { count: 1, from: [{ count: 1, did: operator.did }] }
      );
      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Resolve.Output)(restoredName.body))
          .did ?? null,
        subject.did
      );

      const alternateDid = `did:web:${name}.pi.ratking-fleet.invalid`;
      const matching = yield* document(yield* identity(alternateDid));

      yield* requireEqual(
        yield* Effect.promise(
          constant(
            issuer.backfillDirectoryDocument(
              JSON.stringify(matching),
              true,
              alternateDid
            )
          )
        ),
        "backfilled"
      );

      for (const method of [
        Retire.Method,
        SetSuccessor.Method,
        Unretire.Method,
      ]) {
        const ambiguous = yield* call(method.nsid, {
          input: method.nsid === Unretire.Method.nsid ? { name } : input,
        });

        yield* requireEqual(ambiguous.status, 409);

        const refused = yield* Schema.decodeUnknownEffect(Refusal)(
          ambiguous.body
        );

        yield* requireEqual(
          refused.message.includes("multiple public documents match"),
          true
        );
      }

      const canaryName = "client-proof/canary-test-f2aa3f0-bd31-a";

      const canary = yield* identity(
        `did:web:${canaryName.replace("/", ".")}.pi.ratking-fleet.invalid`
      );

      const canaryDocument = JSON.stringify(yield* document(canary));

      yield* requireEqual(
        yield* Effect.promise(
          constant(
            env.MAILBOX.getByName(canary.did).storeDocument(canaryDocument)
          )
        ),
        "stored"
      );

      yield* Effect.promise(
        constant(issuer.cacheDirectoryDocument(canaryDocument))
      );

      const retireCanary = { name: canaryName };

      const repointCanary = { ...retireCanary, successor: next };

      yield* requireEqual(
        yield* call(Retire.Method.nsid, { caller: other, input: retireCanary }),
        forbidden
      );

      const canaryRetired = yield* call(Retire.Method.nsid, {
        caller: canary,
        input: retireCanary,
      });

      yield* requireEqual(canaryRetired.status, 200);

      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Retire.Output)(canaryRetired.body))
          .did,
        canary.did
      );

      yield* requireEqual(
        yield* call(SetSuccessor.Method.nsid, {
          caller: canary,
          input: repointCanary,
        }),
        forbidden
      );

      const canaryRepointed = yield* call(SetSuccessor.Method.nsid, {
        input: repointCanary,
      });

      yield* requireEqual(canaryRepointed.status, 200);

      const routed = yield* call(Resolve.Method.nsid, {
        query: new URLSearchParams(retireCanary),
      });

      yield* requireEqual(routed.status, 200);

      yield* requireEqual(
        (yield* Schema.decodeUnknownEffect(Resolve.Output)(routed.body)).did ??
          null,
        successor.did
      );

      yield* requireEqual(
        yield* call(Unretire.Method.nsid, {
          caller: other,
          input: retireCanary,
        }),
        forbidden
      );

      yield* requireEqual(
        yield* call(Unretire.Method.nsid, {
          caller: canary,
          input: retireCanary,
        }),
        {
          body: { ...retireCanary, cleared: true, did: canary.did },
          status: 200,
        }
      );

      return yield* Effect.void;
    }, Effect.scoped),
    Effect.runPromise
  ),
};
