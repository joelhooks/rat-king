// @effect-diagnostics nodeBuiltinImport:off -- Real Node entrypoint failures must never write non-protocol bytes to stdout.
import { spawnSync } from "node:child_process";
import path from "node:path";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

it.prop(
  "T3 launch rejects a missing thread id and any fixed identity in a thread",
  [Schema.Boolean],
  ([reverse]) => {
    const fixed = ["--as", "example/desk"];

    const cases = [
      { args: ["--t3"], thread: undefined },
      { args: ["--t3"], thread: "  " },
      { args: fixed, thread: "abcde123" },
      {
        args: reverse ? ["--t3", ...fixed] : [...fixed, "--t3"],
        thread: "abcde123",
      },
    ];

    for (const { args, thread } of cases) {
      const result = spawnSync(
        process.execPath,
        [path.resolve("apps/ratking-mcp/bin/ratking-mcp.ts"), ...args],
        {
          encoding: "utf-8",
          env: {
            RATKING_CONFIG: "/nonexistent/example.json",
            RATKING_NAME: "example/desk",
            T3CODE_THREAD_ID: thread,
          },
          input: "",
          timeout: 10_000,
        }
      );

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Usage");
      expect(result.stdout).toBe("");
    }
  },
  { arbitrary: { runs: 1 }, timeout: 60_000 }
);

it.live.prop(
  "only a matching T3 build starts; stale, missing and broken bundles fall back once without polluting stdout",
  [Schema.Boolean],
  ([reverse]) =>
    Effect.gen(function* launch() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(root, "bin");
      const dist = path.join(root, "dist");
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(dist);
      yield* fs.copyFile(
        path.resolve("apps/ratking-mcp/bin/launch.mjs"),
        path.join(bin, "launch.mjs")
      );
      yield* fs.writeFileString(
        path.join(bin, "revision.mjs"),
        'export const revision = () => "current";'
      );
      yield* fs.writeFileString(
        path.join(bin, "serve.ts"),
        'process.stdout.write("source");'
      );
      const cases = ["current", "old", "broken", "missing"];

      for (const version of reverse ? cases.toReversed() : cases) {
        const file = path.join(dist, "t3.mjs");

        yield* version === "missing"
          ? fs.remove(file, { force: true })
          : fs.writeFileString(
              file,
              version === "broken"
                ? 'const __ratkingSource = "current"; export {'
                : `const __ratkingSource = "${version}"; process.stdout.write("bundle");`
            );

        const result = spawnSync(
          process.execPath,
          [path.join(bin, "launch.mjs"), "--t3"],
          {
            encoding: "utf-8",
            env: { T3CODE_THREAD_ID: "sample" },
            timeout: 5000,
          }
        );

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(version === "current" ? "bundle" : "source");
        expect(result.stderr.split("\n").filter(Boolean)).toHaveLength(
          version === "current" ? 0 : 1
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1 }, timeout: 30_000 }
);

const Refusal = Schema.Struct({
  failed: Schema.NonEmptyString,
  next: Schema.NonEmptyString,
  why: Schema.NonEmptyString,
});

it.prop(
  "entrypoint refusals are compact JSON on stderr only, for missing configuration and invalid arguments",
  [Schema.Boolean],
  ([firstValidArgs]) => {
    for (const validArgs of [firstValidArgs, !firstValidArgs]) {
      const args = validArgs ? ["--as", "grokbot/example"] : [];

      const result = spawnSync(
        process.execPath,
        [path.resolve("apps/ratking-mcp/bin/ratking-mcp.ts"), ...args],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            RATKING_CONFIG: "/nonexistent/example-ratking-config.json",
            T3CODE_THREAD_ID: undefined,
          },
          input: "",
          timeout: 10_000,
        }
      );

      expect(result.status).toBe(validArgs ? 1 : 2);
      expect(result.stdout).toBe("");

      const refusal = Schema.decodeUnknownSync(Schema.fromJsonString(Refusal))(
        result.stderr.trim()
      );

      expect(refusal.failed).toBe(validArgs ? "Startup" : "Usage");
    }
  },
  { arbitrary: { runs: 2 } }
);
