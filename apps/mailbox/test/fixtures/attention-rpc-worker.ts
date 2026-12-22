/* oxlint-disable typescript/promise-function-async -- Worker fetch adapters return runtime promises. */
import * as GetPreferences from "@rat-king/lexicon/attention.getPreferences";
import * as GetStatus from "@rat-king/lexicon/attention.getStatus";
import { Clock, Effect, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { flow } from "effect/Function";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import worker from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer, Mailbox } from "../../src/worker.ts";

export default {
  test: flow(
    Effect.fn("Test.attentionRpc")(function* attentionRpc(
      ...[, bindings]: readonly [unknown, Bindings]
    ) {
      const caller = yield* identity("did:web:reader.example.invalid");

      const env = {
        ...bindings,
        DID_DOCUMENTS: JSON.stringify([yield* document(caller)]),
      };

      const signing = yield* importSigning(caller);

      for (const { nsid } of [GetStatus.Method, GetPreferences.Method]) {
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
          signing,
          `${caller.did}#atproto`
        );

        const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");
        url.searchParams.set("did", caller.did);

        const request = new Request(url, {
          headers: { authorization: `Bearer ${token}` },
        });

        const response = yield* Effect.promise(() =>
          worker.fetch(request, env)
        );

        if (response.status !== 200) {
          return yield* new TestFailure({
            message: `${nsid} returned ${response.status}`,
          });
        }

        const body: unknown = yield* Effect.promise(() => response.json());

        yield* nsid === GetStatus.Method.nsid
          ? Schema.decodeUnknownEffect(GetStatus.Output)(body)
          : Schema.decodeUnknownEffect(GetPreferences.Output)(body);
      }

      return yield* Effect.void;
    }),
    Effect.runPromise
  ),
};
