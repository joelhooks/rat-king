import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as ListRetired from "@rat-king/lexicon/identity.listRetired";
import * as Resolve from "@rat-king/lexicon/identity.resolveRecipient";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import { Clock, Effect, Equal, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { constant, flow } from "effect/Function";

import { serviceToken } from "../../../../packages/mailbox-client/src/auth.ts";
import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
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

      const subject = yield* identity(
        "did:web:former-owner.agents.example.invalid"
      );

      const successor = yield* identity(
        "did:web:current-desk.agents.example.invalid"
      );

      const subjectDocument = yield* document(subject);
      const successorDocument = yield* document(successor);

      const signedEnv = {
        ...env,
        DID_DOCUMENTS: JSON.stringify([
          yield* document(operator),
          subjectDocument,
        ]),
      };

      const call = Effect.fn("Fixture.call")(function* call(
        nsid: string,
        options: {
          readonly query?: URLSearchParams;
          readonly input?: Schema.Json;
          readonly self?: boolean;
          readonly views?: "projected";
        } = {}
      ) {
        const caller = options.self === true ? subject : operator;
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

        const workerEnv =
          options.views === undefined
            ? signedEnv
            : { ...signedEnv, NAME_STATE_VIEWS: options.views };

        const response = yield* Effect.promise(
          constant(worker.fetch(request, workerEnv))
        );

        const body = yield* Effect.promise(constant(response.json())).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
        );

        return { body, status: response.status };
      });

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

      const target = env.MAILBOX.getByName(successor.did);

      yield* requireEqual(
        yield* Effect.promise(
          constant(target.storeDocument(JSON.stringify(successorDocument)))
        ),
        "stored"
      );

      const query = new URLSearchParams({ did: subject.did });
      const bootstrap = yield* call(Peer.Method.nsid, { query });

      const projected = yield* call(Peer.Method.nsid, {
        query,
        views: "projected",
      });

      const degraded = yield* call(Peer.Method.nsid, { query });

      for (const [response, mode] of [
        [bootstrap, "bootstrap"],
        [projected, "projected"],
        [degraded, "degraded"],
      ] as const) {
        yield* requireEqual(response.status, 200);

        const peer = yield* Schema.decodeUnknownEffect(Peer.Output)(
          response.body
        );

        yield* requireEqual(peer.directory ?? null, mode);
      }

      const input = { name: "former-owner", successor: "current-desk" };

      yield* requireEqual(
        (yield* call(Retire.Method.nsid, { input, self: true })).status,
        403
      );

      const retired = yield* call(Retire.Method.nsid, { input });
      yield* requireEqual(retired.status, 200);
      yield* requireEqual(yield* call(Retire.Method.nsid, { input }), retired);

      const list = yield* call(ListNames.Method.nsid);
      yield* requireEqual(list.status, 200);

      const names = yield* Schema.decodeUnknownEffect(ListNames.Output)(
        list.body
      );

      yield* requireEqual(
        names.names.some(({ name }) => name === input.name),
        false
      );

      const index = yield* call(ListRetired.Method.nsid, {
        views: "projected",
      });

      yield* requireEqual(index.status, 200);

      const listed = yield* Schema.decodeUnknownEffect(ListRetired.Output)(
        index.body
      );

      yield* requireEqual(
        listed.retired.map(({ did, name, successor: next }) => [
          did,
          name,
          next ?? null,
        ]),
        [[subject.did, input.name, input.successor]]
      );

      const peer = yield* call(Peer.Method.nsid, { query });

      const resolved = yield* call(Resolve.Method.nsid, {
        query: new URLSearchParams({ name: input.name }),
      });

      const Refusal = Schema.Struct({
        error: Schema.String,
        message: Schema.String,
      });

      for (const result of [peer, resolved]) {
        const refusal = yield* Schema.decodeUnknownEffect(Refusal)(result.body);

        yield* requireEqual(result.status, 410);
        yield* requireEqual(refusal.error, "Retired");
        yield* requireEqual(refusal.message.includes(input.successor), true);
      }

      return yield* Effect.void;
    }),
    Effect.runPromise
  ),
};
