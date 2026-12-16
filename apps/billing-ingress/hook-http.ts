import { Clock, Effect, Match, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

import { Ack, BillingFailure } from "./contracts.ts";
import { HookId, HookIngress } from "./hook-contracts.ts";
import { alertKey, readJson } from "./http.ts";

type HookAction = "post" | "pull" | "ack";

const HOOK_PATH = /^\/hooks\/(?<hook>[^/]+)(?<suffix>\/pull|\/ack)?$/u;

const actionOf = (suffix: string | undefined): HookAction =>
  Match.value(suffix).pipe(
    Match.when("/pull", (): HookAction => "pull"),
    Match.when("/ack", (): HookAction => "ack"),
    Match.orElse((): HookAction => "post")
  );

export const hookRoute = (
  pathname: string
): { readonly hook: string; readonly action: HookAction } | undefined => {
  const groups = HOOK_PATH.exec(pathname)?.groups;
  const hook = groups?.hook;

  if (hook === undefined || !Schema.is(HookId)(hook)) {
    return undefined;
  }

  return { action: actionOf(groups?.suffix), hook };
};

export const handleHook = Effect.fn("Hooks.handle")(
  function* handleHook(request: HttpServerRequest.HttpServerRequest) {
    const target = hookRoute(
      new URL(request.url, "https://invented.example").pathname
    );

    const ingress = yield* HookIngress;

    if (target === undefined || !ingress.known(target.hook)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    const method = target.action === "pull" ? "GET" : "POST";

    if (request.method !== method) {
      return HttpServerResponse.empty({
        headers: { allow: method },
        status: 405,
      });
    }

    const supplied = request.headers.authorization ?? "";

    const authorized =
      target.action === "post"
        ? yield* ingress.webhook(target.hook, supplied)
        : yield* ingress.pull(supplied);

    if (!authorized) {
      return HttpServerResponse.empty({ status: 401 });
    }

    if (target.action === "post" && !(yield* ingress.limit(target.hook))) {
      return HttpServerResponse.empty({ status: 429 });
    }

    const queue = ingress.queue(target.hook);

    if (target.action === "pull") {
      return HttpServerResponse.jsonUnsafe(yield* queue.pull(), {
        headers: { "cache-control": "no-store" },
      });
    }

    const { payload, text } = yield* readJson(request);

    if (target.action === "ack") {
      const ack = yield* Schema.decodeUnknownEffect(Ack)(payload).pipe(
        Effect.mapError(() => new BillingFailure({ status: 400 }))
      );

      yield* queue.ack(ack.ids);
    } else {
      yield* queue.insert({
        id: yield* alertKey(payload, text),
        payload,
        receivedAt: yield* Clock.currentTimeMillis,
      });
    }

    return HttpServerResponse.empty({ status: 200 });
  },
  (effect) =>
    effect.pipe(
      Effect.catchTag("BillingFailure", ({ status }) =>
        Effect.succeed(HttpServerResponse.empty({ status }))
      )
    )
);
