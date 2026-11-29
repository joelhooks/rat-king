#!/usr/bin/env node
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";

import type { ProofRun } from "../src/client-proof.ts";

const usage = "Usage: node apps/ratking-cli/bin/client-proof.ts [--smoke]\n";

const args = process.argv.slice(2);

const smoke = args.includes("--smoke");

const mode = smoke ? "smoke" : "full";

const unknown = args.filter((arg) => arg !== "--smoke");

const root = fileURLToPath(new URL("../../..", import.meta.url)).replace(
  /\/$/u,
  ""
);

const write = (line: string) => {
  process.stdout.write(`${line}\n`);
};

const buildFailure = (detail: string) => {
  const ms = Math.round(process.uptime() * 1000);

  return {
    dirty: true,
    failure: { class: "build", detail, step: "import" },
    host: hostname().toLowerCase().split(".")[0] ?? "",
    leakProof: false,
    mode,
    ms,
    schema: "rat-king.client-proof.v1",
    steps: [{ ms, ok: false, step: "import" }],
    tree: "",
    verdict: "fail",
  };
};

if (unknown.length > 0) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else {
  try {
    const [{ Effect, Fiber }, proof] = await Promise.all([
      import("effect"),
      import("../src/client-proof.ts"),
    ]);

    const run: ProofRun = { trace: {} };

    const fiber = Effect.runFork(
      proof.proofRuntime(proof.proveTree(mode, root, run))
    );

    const stop = (signal: NodeJS.Signals) => {
      run.signal = signal;
      Effect.runFork(Fiber.interrupt(fiber));
    };

    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);

    const exit = await Effect.runPromise(Fiber.await(fiber));

    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);

    const receipt = proof.receiptOfExit(
      exit,
      run,
      mode,
      Math.round(process.uptime() * 1000)
    );

    write(JSON.stringify(receipt));
    process.exitCode = proof.exitCodeOf(receipt);
  } catch (error) {
    const clip = await import("@rat-king/ratking-client/clip-detail").then(
      (loaded) => loaded.clipDetail,
      () => () => "proof crashed before its modules loaded"
    );

    write(
      JSON.stringify(
        buildFailure(
          clip(error instanceof Error ? error.message : "proof crashed")
        )
      )
    );
    process.exitCode = 1;
  }
}
