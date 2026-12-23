// @effect-diagnostics nodeBuiltinImport:off -- Alchemy stack CLI reads the optional state-store worker name from the deploy environment.
import { env } from "node:process";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare";
import { localState, Stack } from "alchemy";
import { retain } from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";

import WorkWorker from "./src/work-worker.ts";

const rawStateStore = env.WORK_STATE_STORE;

const stateStoreWorker =
  rawStateStore === undefined ? "" : rawStateStore.trim();

export default Stack(
  "RatKingWork",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
    state:
      stateStoreWorker.length > 0
        ? Cloudflare.state({ workerName: stateStoreWorker })
        : localState(),
  },
  Effect.gen(function* deployWorkHost() {
    const stage = yield* Stage;
    const worker = yield* WorkWorker.pipe(retain(stage === "prod"));

    return {
      stage,
      url: worker.url,
      workerName: worker.workerName,
    };
  })
);
