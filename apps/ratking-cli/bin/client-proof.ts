#!/usr/bin/env node
import { fileURLToPath } from "node:url";

const usage = "Usage: node apps/ratking-cli/bin/client-proof.ts [--smoke]\n";

const args = process.argv.slice(2);

const smoke = args.includes("--smoke");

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
    failure: {
      class: "build",
      detail: detail.replaceAll(/\s+/gu, " ").slice(0, 300),
      step: "import",
    },
    host: "",
    mode: smoke ? "smoke" : "full",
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
    const [{ Effect }, proof] = await Promise.all([
      import("effect"),
      import("../src/client-proof.ts"),
    ]);

    const receipt = await Effect.runPromise(
      proof.proofRuntime(proof.proveTree(smoke ? "smoke" : "full", root))
    );

    write(JSON.stringify(receipt));
    process.exitCode = proof.exitCodeOf(receipt);
  } catch (error) {
    write(
      JSON.stringify(
        buildFailure(error instanceof Error ? error.message : "proof crashed")
      )
    );
    process.exitCode = 1;
  }
}
