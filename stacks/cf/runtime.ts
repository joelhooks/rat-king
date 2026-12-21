import * as Cloudflare from "@alchemy.run/cloudflare";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { deploy } from "alchemy/Deploy";
import { destroy } from "alchemy/Destroy";
import { evalStack } from "alchemy/EvalStack";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Plan from "alchemy/Plan";
import { localState } from "alchemy/State/LocalState";
import { Config, Effect, flow, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { workerName } from "./projection.ts";
import { mailboxStack } from "./stack.ts";
import { teardownProbe } from "./teardown.ts";

export type Action =
  | "plan"
  | "deploy"
  | "destroy-plan"
  | "destroy"
  | "teardown-probe";

// oxlint-disable-next-line typescript/promise-function-async -- A rejecting transport never performs I/O.
export const offlineFetch: typeof fetch = () =>
  Promise.reject(new Error("OFFLINE_HTTP_REFUSED"));

const replicaResponse = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);

  const absent =
    init?.method === "GET" &&
    url.href ===
      "https://api.cloudflare.com/client/v4/accounts/00000000000000000000000000000000/r2/buckets/rat-king-replica-snapshots";

  return Response.json(
    {
      errors: [
        absent
          ? { code: 10_006, message: "NoSuchBucket" }
          : { code: 10_000, message: "OFFLINE_HTTP_REFUSED" },
      ],
      messages: [],
      result: null,
      success: false,
    },
    { status: absent ? 404 : 403 }
  );
};

const emptyReplicaFetch: typeof fetch = flow(
  replicaResponse,
  Effect.succeed,
  Effect.runPromise
);

export const run = (
  action: Action,
  offline: boolean,
  target: "preview" | "standby" | "rehearsal"
) =>
  Effect.gen(function* runPreview() {
    const stage = target === "preview" ? "preview" : "replica";
    const definition = mailboxStack(target);

    if (offline && target !== "preview") {
      if (
        action !== "plan" ||
        (yield* Config.String("CLOUDFLARE_ACCOUNT_ID")) !==
          "00000000000000000000000000000000"
      ) {
        return yield* refuse(
          "Offline replica plans require the synthetic zero account"
        );
      }

      yield* Effect.log(
        "OFFLINE_FIXTURE: synthetic account, R2 bucket absent; not a live diff"
      );
    }

    if (action === "teardown-probe") {
      const labels = yield* Effect.gen(function* authenticatedProbe() {
        const credentials = yield* yield* Cloudflare.Credentials;

        if (credentials.type !== "apiToken") {
          return yield* refuse(
            "Teardown requires Alchemy API-token credentials"
          );
        }

        return yield* teardownProbe(
          yield* Config.String("CLOUDFLARE_ACCOUNT_ID"),
          workerName,
          Redacted.value(credentials.apiToken),
          fetch
        );
      }).pipe(
        Effect.provide(
          Cloudflare.CloudflareApiLive().pipe(
            Layer.provide(Layer.succeed(AuthProviders, {}))
          )
        ),
        Effect.catchCause(() =>
          Effect.succeed([
            "WORKER_ABSENT_FAIL step=credentials-or-probe-runtime",
            "NAMESPACES_ABSENT_FAIL step=credentials-or-probe-runtime",
          ])
        )
      );

      for (const label of labels) {
        yield* Effect.log(label);
      }

      if (labels.some((label) => label.includes("_FAIL"))) {
        return yield* refuse("Teardown probe failed");
      }

      return yield* Effect.void;
    }

    if (action === "deploy") {
      yield* deploy({ stack: definition, stage });
      yield* Effect.log(`${target.toUpperCase()}_DEPLOYED`);

      return yield* Effect.void;
    }

    if (action === "destroy") {
      yield* destroy({ stack: definition, stage });
      yield* Effect.log("PREVIEW_DESTROYED");

      return yield* Effect.void;
    }

    const plan = yield* evalStack(
      definition,
      (stack) =>
        Effect.gen(function* previewPlan() {
          yield* Effect.log(
            JSON.stringify({
              graph: Object.values(stack.resources).map((resource) => ({
                crons:
                  resource.Type === "Cloudflare.Worker"
                    ? Schema.decodeUnknownSync(
                        Schema.Struct({
                          crons: Schema.optional(Schema.Array(Schema.String)),
                        })
                      )(resource.Props).crons
                    : undefined,
                id: resource.LogicalId,
                type: resource.Type,
              })),
              stage: stack.stage,
            })
          );

          return yield* action === "destroy-plan"
            ? Plan.destroy(stack)
            : Plan.make(stack);
        }),
      { stage }
    );

    const summary = Plan.describePlan(plan);

    yield* Effect.log(JSON.stringify(summary));

    const actions = summary.resources.flatMap((resource) => [
      resource.action,
      ...resource.bindings.map((binding) => binding.action),
    ]);

    if (
      action === "plan" &&
      actions.some((entry) => entry === "delete" || entry === "replace")
    ) {
      return yield* refuse("POC plan refuses delete or replace");
    }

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
      offline
        ? {
            preview: offlineFetch,
            rehearsal: emptyReplicaFetch,
            standby: emptyReplicaFetch,
          }[target]
        : fetch
    )
  );
