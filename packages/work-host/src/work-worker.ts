import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { layerDurableObjects } from "@alchemy.run/domain/Cloudflare";
import { Work, workHandlers } from "@rat-king/work-domain";
import { Config, Effect, Layer, Option } from "effect";
import { layerWebCrypto } from "effect/crypto/SecureRandom";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { D1WorkStore } from "./d1-work-store.ts";
import { WorkApi } from "./work-api.ts";
import { isValidWorkBearer } from "./work-auth.ts";

const WorkLive = Work.layer(workHandlers).pipe(
  Layer.provideMerge(D1WorkStore),
  Layer.provide(layerDurableObjects()),
  Layer.merge(layerWebCrypto)
);

export const workEnvironment = Config.option(
  Config.Redacted("WORK_OPERATOR_BEARER")
).pipe(
  Effect.map(
    Option.match({
      onNone: () => ({}),
      onSome: (value) => ({ WORK_OPERATOR_BEARER: value }),
    })
  )
);

export default class WorkWorker extends Worker<WorkWorker>()(
  "WorkWorker",
  Effect.gen(function* workWorkerProps() {
    return {
      env: yield* workEnvironment,
      main: import.meta.url,
    };
  }),
  Effect.gen(function* hostWork() {
    const api = yield* WorkApi;

    const configuredToken = yield* Config.option(
      Config.Redacted("WORK_OPERATOR_BEARER")
    );

    const fetch = Effect.gen(function* routeWorkRequest() {
      const request = yield* HttpServerRequest;

      const { pathname } = new URL(request.url, "http://work.invalid");

      if (request.method === "GET" && pathname === "/healthz") {
        return HttpServerResponse.jsonUnsafe({
          model: "Work",
          status: "ok",
        });
      }

      if (!isValidWorkBearer(configuredToken, request.headers.authorization)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "Unauthorized" },
          { status: 401 }
        );
      }

      return yield* api.fetch;
    });

    return { fetch };
  }).pipe(Effect.provide(WorkLive))
) {}
