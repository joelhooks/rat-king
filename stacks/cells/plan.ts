import { localState, Stack } from "alchemy";
import { evalStack } from "alchemy/EvalStack";
import * as Plan from "alchemy/Plan";
import { Effect, Layer } from "effect";

import { Celld } from "../../packages/alchemy-nest/src/celld.ts";
import { ObjectStore } from "../../packages/alchemy-nest/src/object-store.ts";
import { offlineLayer } from "../../packages/alchemy-nest/src/offline.ts";
import { ReleaseSource } from "../../packages/alchemy-nest/src/release.ts";
import { cellsStack, cellsStage } from "./stack.ts";

export const cellsProviders = Layer.merge(
  ObjectStore.providers(),
  Celld.providers()
).pipe(
  Layer.provide(offlineLayer),
  Layer.provide(
    Layer.succeed(ReleaseSource, {
      get: () => Effect.die("Offline plan must not download"),
    })
  )
);

export const planCells = (input: Parameters<typeof cellsStack>[0]) =>
  evalStack(
    Stack(
      "hosted-cells",
      { providers: cellsProviders, state: localState() },
      cellsStack(input).pipe(Effect.orDie)
    ),
    (compiled) => Plan.make(compiled),
    { stage: cellsStage }
  );
