import { Effect, Layer, Schema } from "effect";

import { secretMatches } from "./auth.ts";
import type { BillingBindings } from "./bindings.ts";
import { Alerts, BillingFailure } from "./contracts.ts";
import { HookIngress, hookSecretBinding } from "./hook-contracts.ts";

/* oxlint-disable typescript/promise-function-async -- Durable Object and rate-limit bindings are Promise-based. */

export interface HookBindings {
  readonly HOOK_PULL_CREDENTIAL: string;
  readonly ALERTS: BillingBindings["ALERTS"];
  readonly RATE_LIMIT: BillingBindings["RATE_LIMIT"];
  readonly [secret: `HOOK_SECRET_${string}`]: string | undefined;
}

const unavailable = () => new BillingFailure({ status: 503 });

const secretOf = (env: HookBindings, hook: string) => {
  const secret = env[hookSecretBinding(hook)];

  return secret === undefined || secret === "" ? undefined : secret;
};

export const hookServices = (env: HookBindings) =>
  Layer.succeed(HookIngress, {
    known: (hook) => secretOf(env, hook) !== undefined,
    limit: (hook) =>
      Effect.tryPromise({
        catch: unavailable,
        try: () => env.RATE_LIMIT.limit({ key: `hook:${hook}` }),
      }).pipe(Effect.map(({ success }) => success)),
    pull: (value) =>
      secretMatches(`Bearer ${env.HOOK_PULL_CREDENTIAL}`, value).pipe(
        Effect.map((same) => env.HOOK_PULL_CREDENTIAL.length > 0 && same)
      ),
    queue: (hook) => ({
      ack: (ids) =>
        Effect.tryPromise({
          catch: unavailable,
          try: () => env.ALERTS.getByName(hook).ack([...ids]),
        }).pipe(Effect.asVoid),
      insert: (alert) =>
        Effect.tryPromise({
          catch: unavailable,
          try: () => env.ALERTS.getByName(hook).insert(alert),
        }).pipe(Effect.asVoid),
      pull: () =>
        Effect.tryPromise({
          catch: unavailable,
          try: () => env.ALERTS.getByName(hook).pull(),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Alerts)),
          Effect.mapError(unavailable)
        ),
    }),
    webhook: (hook, value) => {
      const secret = secretOf(env, hook);

      return secret === undefined
        ? Effect.succeed(false)
        : secretMatches(`Bearer ${secret}`, value);
    },
  });
