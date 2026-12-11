import type { Effect } from "effect";
import { Context, Schema } from "effect";

export const WorkerMode = Schema.Literals([
  "bootstrap",
  "installed",
  "wrong",
  "unavailable",
  "transport",
  "invalid-schema",
]);

export const isWorkerInstall = (argv: readonly string[]) =>
  argv[0] === "sh" && argv.some((argument) => argument.includes(" deploy "));

export const celldVersion = "7ef845a3946d0e32";

export const deployReceipt = (version: string) => ({
  dry_run: false,
  location: `s3://example/deploy/example-worker/${version}`,
  version,
  worker: "example-worker",
});

export const nodeState = (version: string, generation: number) => ({
  deployment: {
    generation,
    prefix: `deploy/example-worker/${version}`,
    version,
  },
});

export const readsNodeState = (argv: readonly string[]) =>
  argv[0] === "curl" && argv.at(-1)?.endsWith("/state") === true;

export class WorkerFixture extends Context.Service<
  WorkerFixture,
  {
    readonly installs: Effect.Effect<number>;
    readonly set: (mode: typeof WorkerMode.Type) => Effect.Effect<void>;
  }
>()("Test/InstanceWorkerFixture") {}
