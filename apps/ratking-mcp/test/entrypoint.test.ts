// @effect-diagnostics nodeBuiltinImport:off -- Real Node entrypoint failures must never write non-protocol bytes to stdout.
import { spawnSync } from "node:child_process";
import path from "node:path";

import { it } from "@effect/vitest";
import { Schema } from "effect";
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
