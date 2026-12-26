import { ReplayAuthority } from "@rat-king/mailbox-client";
import { Effect, Layer } from "effect";

import type { Bindings } from "./bindings.ts";
import { failure, unavailable } from "./failure.ts";
import { byExpiryName } from "./replica.ts";

export { ReplayAuthority } from "@rat-king/mailbox-client";

export type { ReplayInterface } from "@rat-king/mailbox-client";

const ask = <Answer>(consumed: () => Promise<Answer>) =>
  Effect.tryPromise({
    catch: (cause) => unavailable(`login check: ${String(cause)}`),
    try: consumed,
  });

export const replayLayer = (env: Bindings) =>
  Layer.succeed(
    ReplayAuthority,
    ReplayAuthority.of({
      consume: Effect.fn("AuthTokens.consume")(function* consume(
        { exp, iss, jti },
        now
      ) {
        const [inTokens, byExpiry] = yield* Effect.all(
          [
            // oxlint-disable-next-line typescript/promise-function-async -- Effect adapters require lazy Promise thunks.
            ask(() =>
              env.AUTH_TOKENS.getByName(env.SERVICE_DID).consume(
                iss,
                jti,
                exp,
                now
              )
            ),
            // oxlint-disable-next-line typescript/promise-function-async -- Effect adapters require lazy Promise thunks.
            ask(() =>
              env.AUTH_TOKENS.getByName(
                byExpiryName(env.SERVICE_DID)
              ).consumeByExpiry(iss, jti, exp, now)
            ),
          ],
          { concurrency: "unbounded" }
        );

        if (byExpiry === "expired") {
          return yield* Effect.fail(
            failure(
              "AuthRequired",
              401,
              "Service token expired by the token store's clock"
            )
          );
        }

        if (!inTokens || byExpiry !== "recorded") {
          return yield* Effect.fail(
            failure("AuthRequired", 401, "Reused service token")
          );
        }

        return yield* Effect.void;
      }),
    })
  );
