import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

it.live("Node resolves the client root to the existing service tags", () =>
  Effect.gen(function* resolveRoot() {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;

    const code = yield* processes.exitCode(
      ChildProcess.make(
        process.execPath,
        [
          "--no-global-search-paths",
          "--input-type=module",
          "--eval",
          `
            import assert from "node:assert/strict";
            import { Inbox, RatKing } from "@rat-king/ratking-client";
            import * as facade from "@rat-king/ratking-client/ratking";

            assert.equal(RatKing, facade.RatKing);
            assert.equal(Inbox, facade.Inbox);
            assert.notEqual(RatKing.key, Inbox.key);
          `,
        ],
        { cwd: import.meta.dirname, stderr: "inherit" }
      )
    );

    expect(code).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer))
);
