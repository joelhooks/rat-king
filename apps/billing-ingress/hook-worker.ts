import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { hookServices } from "./hook-bindings.ts";
import type { HookBindings } from "./hook-bindings.ts";
import { handleHook } from "./hook-http.ts";

/* oxlint-disable typescript/promise-function-async -- Cloudflare fetch is a Promise boundary. */

export { BillingQueue as HookQueue } from "./worker.ts";

export default {
  fetch: (request: Request, env: HookBindings) =>
    Effect.runPromise(
      handleHook(HttpServerRequest.fromWeb(request)).pipe(
        Effect.provide(hookServices(env)),
        Effect.map(HttpServerResponse.toWeb)
      )
    ),
};
