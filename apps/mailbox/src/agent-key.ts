import { HarnessFailure } from "@rat-king/agent-runtime";
import { EnvelopeFailure } from "@rat-king/envelope/failure";
import { DidResolver } from "@rat-king/mailbox-client";
import { Effect } from "effect";

import { documentsLayer } from "./documents.ts";

export const resolveAgentKey =
  (env: Parameters<typeof documentsLayer>[0]) =>
  (did: string, keyId: string, purpose: "authentication" | "keyAgreement") =>
    Effect.gen(function* resolveKey() {
      const resolver = yield* DidResolver;

      return yield* resolver.resolve(did, keyId, purpose);
    }).pipe(
      Effect.provide(documentsLayer(env)),
      Effect.mapError(({ status }) =>
        status >= 500
          ? new HarnessFailure({
              operation: "key.lookup",
              reason: "Key directory unavailable",
            })
          : new EnvelopeFailure({ reason: "Unauthorized agent envelope key" })
      )
    );
