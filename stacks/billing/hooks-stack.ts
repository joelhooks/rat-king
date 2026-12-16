import * as Cloudflare from "@alchemy.run/cloudflare";
import { localState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import { Config, Effect, Path, Redacted } from "effect";

import {
  credentialCollisions,
  HOOK_RATE_LIMIT,
  hookSecretBinding,
} from "../../apps/billing-ingress/hook-contracts.ts";
import { workerBundle } from "../../packages/alchemy-nest/src/worker-bundle.ts";
import { hookIds } from "./hook-ids.ts";

export const hookWorkerProps = (
  hostname: string,
  script: string,
  pull: Redacted.Redacted,
  secrets: readonly (readonly [string, Redacted.Redacted])[]
) => ({
  bundle: false,
  compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
  domain: hostname,
  env: {
    ...Object.fromEntries(
      secrets.map(([hook, secret]) => [hookSecretBinding(hook), secret])
    ),
    ALERTS: Cloudflare.DurableObject("ALERTS", { className: "HookQueue" }),
    HOOK_PULL_CREDENTIAL: pull,
    RATE_LIMIT: Cloudflare.Workers.RateLimit("RATE_LIMIT", {
      namespaceId: HOOK_RATE_LIMIT.namespaceId,
      simple: { limit: HOOK_RATE_LIMIT.limit, period: HOOK_RATE_LIMIT.period },
    }),
  },
  name: "hook-alert-ingress",
  script,
  workersDev: { enabled: false, previewsEnabled: false },
});

const offlineProvider = Provider.effect(
  Cloudflare.Worker,
  Effect.succeed({
    delete: () => Effect.die("OFFLINE_MUTATION_REFUSED"),
    // oxlint-disable-next-line unicorn/no-useless-undefined -- Provider.read requires undefined (not void) to mean absent.
    read: () => Effect.succeed(undefined),
    reconcile: () => Effect.die("OFFLINE_MUTATION_REFUSED"),
  })
);

export const hooksStack = (offline: boolean) =>
  Stack(
    "hooks",
    {
      providers: offline ? offlineProvider : Cloudflare.providers(),
      state: localState(),
    },
    Effect.gen(function* hooks() {
      const path = yield* Path.Path;
      const hostname = yield* Config.String("RAT_KING_HOOKS_HOSTNAME");

      if (
        !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u.test(hostname)
      ) {
        return yield* Effect.die("Invalid hooks hostname");
      }

      const ids = yield* hookIds;

      const secrets = yield* Effect.forEach(
        ids,
        (hook) =>
          Config.Redacted(hookSecretBinding(hook)).pipe(
            Effect.map((secret) => [hook, secret] as const)
          ),
        { concurrency: 1 }
      );

      const pull = yield* Config.Redacted("HOOK_PULL_CREDENTIAL");

      const colliding = credentialCollisions(
        Redacted.value(pull),
        secrets.map(
          ([hook, secret]) =>
            [hookSecretBinding(hook), Redacted.value(secret)] as const
        )
      );

      if (colliding.length > 0) {
        return yield* Effect.die(
          `Hook credentials must be distinct; shared value in ${colliding.join(", ")}`
        );
      }

      const script = yield* workerBundle(
        path.resolve(
          import.meta.dirname,
          "../../apps/billing-ingress/hook-worker.ts"
        )
      );

      const worker = yield* Cloudflare.Worker(
        "ingress",
        hookWorkerProps(hostname, script, pull, secrets)
      );

      return { url: worker.url };
    }).pipe(Effect.orDie)
  );
