// @effect-diagnostics globalFetch:off -- The sole operator transport is explicitly selected at the composition root.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { deploy } from "alchemy/Deploy";
import { destroy } from "alchemy/Destroy";
import { evalStack } from "alchemy/EvalStack";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Plan from "alchemy/Plan";
import { localState } from "alchemy/State/LocalState";
import { Config, ConfigProvider, Console, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import {
  HOOK_RATE_LIMIT,
  hookSecretBinding,
} from "../../apps/billing-ingress/hook-contracts.ts";
import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { hooksStack } from "./hooks-stack.ts";
import type { Action } from "./runtime.ts";
import { offlineFetch } from "./runtime.ts";

export const run = (action: Action, offline: boolean, ids: readonly string[]) =>
  Effect.gen(function* runHooks() {
    const stack = hooksStack(offline);

    if (action === "deploy") {
      yield* deploy({ stack, stage: "pilot" });

      return yield* Effect.void;
    }

    if (action === "destroy") {
      yield* destroy({ stack, stage: "pilot" });

      return yield* Effect.void;
    }

    const plan =
      action === "plan"
        ? yield* evalStack(stack, (compiled) => Plan.make(compiled), {
            stage: "pilot",
          })
        : yield* evalStack(stack, (compiled) => Plan.destroy(compiled), {
            stage: "pilot",
          });

    const description = Plan.describePlan(plan);

    if (
      action === "plan" &&
      Object.values(description.resources).some(
        ({ action: planned }) => planned === "delete" || planned === "replace"
      )
    ) {
      return yield* refuse("Hooks plan refuses delete or replace");
    }

    yield* Console.log(
      JSON.stringify(
        {
          mode: offline
            ? "offline-empty-state-assumption-NOT-live-reconciliation"
            : "live-read-plan",
          plan: description,
          surface: {
            durableObjects: [{ binding: "ALERTS", className: "HookQueue" }],
            hooks: ids,
            hostname: yield* Config.String("RAT_KING_HOOKS_HOSTNAME"),
            paths: [
              "POST /hooks/<id>",
              "GET /hooks/<id>/pull",
              "POST /hooks/<id>/ack",
            ],
            rateLimit: { binding: "RATE_LIMIT", ...HOOK_RATE_LIMIT },
            secrets: [
              "HOOK_PULL_CREDENTIAL",
              ...ids.map(hookSecretBinding),
            ].map((name) => ({
              name,
              type: "secret_text",
              value: "[REDACTED]",
            })),
            workersDev: false,
          },
        },
        null,
        2
      )
    );

    return yield* Effect.void;
  }).pipe(
    provideFreshArtifactStore,
    Effect.provide(
      Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AuthProvidersLive),
        FetchHttpClient.layer,
        Layer.mergeAll(
          AlchemyContextLive,
          localState(),
          layerNonInteractive()
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              AuthProvidersLive
            )
          )
        )
      )
    ),
    Effect.provideService(
      FetchHttpClient.Fetch,
      offline ? offlineFetch : fetch
    ),
    Effect.provide(
      offline
        ? ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown(
              Object.fromEntries(
                ["HOOK_PULL_CREDENTIAL", ...ids.map(hookSecretBinding)].map(
                  (name) => [name, "offline-unset"]
                )
              )
            ),
            { asPrimary: true }
          )
        : Layer.empty
    )
  );
