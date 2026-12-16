import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { AlertValue } from "./contracts.ts";
import type { BillingFailure } from "./failure.ts";

export const HookId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)
);

export const hookSecretBinding = (hook: string) =>
  `HOOK_SECRET_${hook.toUpperCase().replaceAll("-", "_")}` as const;

export const HOOK_PULL_BINDING = "HOOK_PULL_CREDENTIAL";

export const credentialCollisions = (
  pull: string,
  secrets: readonly (readonly [string, string])[]
): readonly string[] => {
  const all = [[HOOK_PULL_BINDING, pull] as const, ...secrets];

  return all.flatMap(([name, value]) =>
    value !== "" &&
    all.some(([other, candidate]) => other !== name && candidate === value)
      ? [name]
      : []
  );
};

export const HOOK_RATE_LIMIT = {
  limit: 30,
  namespaceId: 1002,
  period: 60,
} as const;

export interface HookQueuePort {
  readonly insert: (alert: AlertValue) => Effect.Effect<void, BillingFailure>;
  readonly pull: () => Effect.Effect<readonly AlertValue[], BillingFailure>;
  readonly ack: (ids: readonly string[]) => Effect.Effect<void, BillingFailure>;
}

export class HookIngress extends Context.Service<
  HookIngress,
  {
    readonly known: (hook: string) => boolean;
    readonly webhook: (
      hook: string,
      value: string
    ) => Effect.Effect<boolean, BillingFailure>;
    readonly pull: (value: string) => Effect.Effect<boolean, BillingFailure>;
    readonly limit: (hook: string) => Effect.Effect<boolean, BillingFailure>;
    readonly queue: (hook: string) => HookQueuePort;
  }
>()("Hooks.Ingress") {}
