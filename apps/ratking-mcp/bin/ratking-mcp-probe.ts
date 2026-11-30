#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";

import { probe } from "../src/hosted/probe.ts";

const [flag, url, tokenFlag, tokenOrigin, ...extra] = process.argv.slice(2);

const refreshToken = process.env.RATKING_MCP_PROBE_REFRESH ?? "";

if (
  flag !== "--url" ||
  url === undefined ||
  refreshToken.length === 0 ||
  extra.length > 0 ||
  (tokenFlag !== undefined &&
    (tokenFlag !== "--token-origin" || tokenOrigin === undefined))
) {
  process.stdout.write(
    `${JSON.stringify({ next: "RATKING_MCP_PROBE_REFRESH=<from the secret store> ratking-mcp-probe --url https://<host> --token-origin http://127.0.0.1:<port>", ok: false, reason: "Provide --url, --token-origin for a non-loopback URL, and the leased probe refresh token.", step: "usage" })}\n`
  );
  process.exitCode = 2;
} else {
  NodeRuntime.runMain(
    probe(
      tokenOrigin === undefined
        ? { refreshToken, url }
        : { refreshToken, tokenOrigin, url }
    ).pipe(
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
