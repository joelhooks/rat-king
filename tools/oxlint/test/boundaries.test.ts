import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";

import crossings from "../../../scripts/private-imports.json" with { type: "json" };
import { diagnostics, fragments, spelling } from "./lint-fixture.ts";

const category = "rat-stack-boundaries";

const provider = "no-core-adapters";

const boundary = "no-cross-layer-imports";

for (const filename of [
  "packages/board-domain/src/task.ts",
  "packages/remembers/src/recall.ts",
  "apps/mailbox/src/lease.ts",
  "packages/agent-runtime/src/port.ts",
]) {
  it.effect(`enforces provider isolation on the real ${filename}`, () =>
    Effect.gen(function* checkDomain() {
      const fs = yield* FileSystem.FileSystem;
      const source = yield* fs.readFileString(filename);
      expect(source.length).toBeGreaterThan(0);
      yield* diagnostics(category, provider, source, 0, filename);
      yield* diagnostics(
        category,
        provider,
        `${source}\nimport "cloudflare:workers";\nexport * from "effect/unstable/http";`,
        2,
        filename
      );
    }).pipe(Effect.provide(NodeServices.layer))
  );
}

it.effect.prop(
  "a stack may install providers and public contracts but not a new private path",
  [spelling],
  ([{ suffix, gap }]) =>
    Effect.gen(function* stack() {
      const filename = `stacks/nest/probe${suffix}.ts`;
      const source = `import "cloudflare:workers"; export * from "@rat-king/remembers/recall";`;
      yield* diagnostics(category, provider, source, 0, filename);
      yield* diagnostics(category, boundary, source, 0, filename);
      yield* diagnostics(
        category,
        boundary,
        `${source}${gap}import("../../packages/remembers/src/recall.ts");`,
        1,
        filename
      );
    }),
  { ...fragments, timeout: 30_000 }
);

it.effect(
  "an exception is specific to its path and must shrink when retired",
  () =>
    Effect.gen(function* ratchet() {
      const [entry] = Object.entries(crossings);

      if (entry === undefined) {
        return;
      }

      const [filename, permitted] = entry;
      const source = permitted.map((path) => `import "${path}";`);
      yield* diagnostics(category, boundary, source.join("\n"), 0, filename);
      yield* diagnostics(
        category,
        boundary,
        source.slice(1).join("\n"),
        1,
        filename
      );
      yield* diagnostics(
        category,
        boundary,
        [...source, 'import "packages/board-domain/src/probe.ts";'].join("\n"),
        1,
        filename
      );
    })
);

it.effect("keeps adapters, apps and stack wiring out of the wrong owners", () =>
  Effect.gen(function* ownership() {
    yield* diagnostics(
      category,
      provider,
      'import "../adapters/sqlite.ts"; import "@rat-king/remembers/sqlite";',
      2,
      "packages/remembers/src/probe.ts"
    );
    yield* diagnostics(
      category,
      boundary,
      'import type { Task } from "@rat-king/board-domain";',
      1,
      "packages/capability/src/probe.ts"
    );
    yield* diagnostics(
      category,
      boundary,
      'import "@rat-king/mailbox";',
      1,
      "packages/remembers-host/src/probe.ts"
    );
    yield* diagnostics(
      category,
      boundary,
      'export * from "../../../stacks/nest/stack.ts";',
      1,
      "apps/mailbox/src/probe.ts"
    );
    yield* diagnostics(
      category,
      provider,
      'import "cloudflare:workers";',
      0,
      "packages/remembers-host/src/probe.ts"
    );
  })
);
