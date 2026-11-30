#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect } from "effect";

import { checkPublicUrl, readHostedConfig } from "../src/hosted/config.ts";
import { readExposure } from "../src/hosted/exposure.ts";

const [flag, configPath] = process.argv.slice(2);

if (flag !== "--config" || configPath === undefined) {
  process.stderr.write(
    `${JSON.stringify({ failed: "Usage", next: "ratking-mcp-exposure --config <hosted.json>", why: "Exactly --config and a hosted config path are required." })}\n`
  );
  process.exitCode = 2;
} else {
  NodeRuntime.runMain(
    Effect.gen(function* exposure() {
      const config = yield* readHostedConfig(configPath);

      if (config.publicUrl === undefined || config.tailscale === undefined) {
        process.stderr.write(
          `${JSON.stringify({ failed: "Config", next: "Set publicUrl and tailscale in the hosted config.", why: "The read-back needs the public URL and the tailscale CLI path." })}\n`
        );
        process.exitCode = 1;

        return;
      }

      const observed = yield* readExposure(
        config.tailscale,
        yield* checkPublicUrl(config.publicUrl)
      );

      process.stdout.write(
        `${JSON.stringify({ configuredExposure: config.exposure, event: "serve", ...observed })}\n`
      );

      process.exitCode = observed.exposure === "unknown" ? 1 : 0;
    }).pipe(
      Effect.match({
        onFailure: (failure) => {
          process.stderr.write(
            `${JSON.stringify({ failed: failure._tag, next: "Check the hosted config.", why: failure.reason })}\n`
          );
          process.exitCode = 1;
        },
        onSuccess: () => {
          process.exitCode ??= 0;
        },
      }),
      Effect.provide(NodeServices.layer)
    ),
    { disableErrorReporting: true }
  );
}
