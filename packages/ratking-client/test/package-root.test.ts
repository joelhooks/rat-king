import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

it.live(
  "Node resolves the explicit client root to the same values as the ratking subpath",
  () =>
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
            import * as root from "@rat-king/ratking-client";
            import * as facade from "@rat-king/ratking-client/ratking";

            assert.notEqual(root, facade);
            assert.deepEqual(Object.keys(root), Object.keys(facade));
            for (const key of Object.keys(root)) {
              assert.equal(root[key], facade[key], key);
            }
            assert.notEqual(root.RatKing.key, root.Inbox.key);
          `,
          ],
          { cwd: import.meta.dirname, stderr: "inherit" }
        )
      );

      expect(code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer))
);
