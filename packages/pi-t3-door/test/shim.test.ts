import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { fixtureDir } from "./fixture-dir.ts";

const Reply = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.optionalKey(
      Schema.Struct({ disposition: Schema.optionalKey(Schema.String) })
    ),
    error: Schema.optionalKey(Schema.String),
    id: Schema.String,
    success: Schema.Boolean,
  })
);

it.live(
  "the real shim only swallows the provider's service-tier control frame and refuses unpaired, image or unsupported input",
  () =>
    Effect.gen(function* checkRpc() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fixtureDir;
      const configPath = `${dir}/config.json`;

      yield* fs.writeFileString(
        configPath,
        JSON.stringify({
          notBefore: "2026-01-01T00:00:00Z",
          piSessionId: "pi",
          readTokenFile: `${dir}/unused`,
          stateDir: `${dir}/state`,
          t3Origin: "http://127.0.0.1:3333",
          threadId: "paired",
        }),
        { mode: 0o600 }
      );

      const stdin = [
        { id: "state", type: "get_state" },
        { id: "synthetic", message: "/t3-service-tier sample", type: "prompt" },
        {
          id: "typed",
          message: "/t3-service-tier sample",
          streamingBehavior: "steer",
          type: "prompt",
        },
        { id: "prefix", message: "/t3-service-tier-other", type: "prompt" },
        {
          id: "image",
          images: [{ data: "unused" }],
          message: "text",
          type: "prompt",
        },
        { id: "compact", type: "compact" },
      ]
        .map((frame) => `${JSON.stringify(frame)}\n`)
        .join("");

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [new URL("../src/shim.ts", import.meta.url).pathname],
          {
            env: { T3CODE_THREAD_ID: "unpaired", T3_DOOR_CONFIG: configPath },
            stdin: Stream.succeed(new TextEncoder().encode(stdin)),
          }
        )
      );

      const stdout = yield* Stream.mkString(Stream.decodeText(child.stdout));

      expect(yield* child.exitCode).toBe(0);

      const decode = Schema.decodeUnknownEffect(Reply);

      const replies = yield* Effect.forEach(stdout.trim().split("\n"), (line) =>
        decode(line)
      );

      expect(replies).toEqual([
        {
          error: "Switchboard Pi provider refuses this thread",
          id: "state",
          success: false,
        },
        { data: { disposition: "handled" }, id: "synthetic", success: true },
        {
          error: "Switchboard Pi provider refuses this thread",
          id: "typed",
          success: false,
        },
        {
          error: "Switchboard Pi provider refuses this thread",
          id: "prefix",
          success: false,
        },
        {
          error: "Switchboard accepts text prompts only",
          id: "image",
          success: false,
        },
        {
          error:
            "Switchboard text bridge does not support Pi RPC command compact",
          id: "compact",
          success: false,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
