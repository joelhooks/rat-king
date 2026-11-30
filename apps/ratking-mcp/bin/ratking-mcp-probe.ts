#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";

import { probe } from "../src/hosted/probe.ts";

const [flag, url] = process.argv.slice(2);

const refreshToken = process.env.RATKING_MCP_PROBE_REFRESH ?? "";

if (flag !== "--url" || url === undefined || refreshToken.length === 0) {
  process.stdout.write(
    `${JSON.stringify({ next: "RATKING_MCP_PROBE_REFRESH=<from the secret store> ratking-mcp-probe --url https://<host>", ok: false, reason: "Exactly --url and a probe refresh token in RATKING_MCP_PROBE_REFRESH are required.", step: "usage" })}\n`
  );
  process.exitCode = 2;
} else {
  NodeRuntime.runMain(
    probe({ refreshToken, url }).pipe(
      Effect.match({
        onFailure: (failure) => {
          process.stdout.write(
            `${JSON.stringify({ ok: false, reason: failure.reason, step: failure.step })}\n`
          );
          process.exitCode = 1;
        },
        onSuccess: (passed) => {
          process.stdout.write(`${JSON.stringify(passed)}\n`);
        },
      })
    ),
    { disableErrorReporting: true }
  );
}
