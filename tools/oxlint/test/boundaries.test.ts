import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";

import crossings from "../../../scripts/private-imports.json" with { type: "json" };
import { diagnostics, fragments, spelling } from "./lint-fixture.ts";

const root = `${import.meta.dirname}/../../..`;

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
      const source = yield* fs.readFileString(`${root}/${filename}`);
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

it.effect(
  "requires explicit workspace exports, including lexicon and envelope",
  () =>
    Effect.gen(function* exports() {
      const file = "stacks/billing/fixture.ts";
      yield* diagnostics(
        category,
        boundary,
        'import "@rat-king/mailbox-client/payload"; import "@ratking/pi-t3-door/watchdog"; import "./local.ts"; import "@rat-king/lexicon/defs"; import "@rat-king/envelope/canonical";',
        0,
        file
      );

      const denied = [
        "@rat-king/ratking-client/payload",
        "@rat-king/lexicon/unlisted",
        "@rat-king/envelope/unlisted",
        "@rat-king/lexicon/src/defs",
        "@rat-king/envelope/adapters",
        "@rat-king/lexicon/../ratking-client/payload",
        "@rat-king/mailbox-client/src",
        "@rat-king/mailbox-client/adapters",
        "@rat-king/mailbox-client/test/sender.ts",
        "@ratking/pi-t3-door/src/index.ts",
        "../nest/stack.ts",
      ];

      yield* diagnostics(
        category,
        boundary,
        denied.map((path) => `export * from "${path}";`).join("\n"),
        denied.length,
        file
      );
    })
);

it.effect("browser zones reject domain implementations and stack wiring", () =>
  Effect.gen(function* browser() {
    yield* diagnostics(
      category,
      "no-browser-server-imports",
      'import "packages/board-domain/src/task.ts"; import "stacks/cells/stack.ts";',
      2,
      "apps/example/src/client/probe.ts"
    );
  })
);

it.effect(
  "capability stays independent even in tests; tests may exercise stack wiring",
  () =>
    Effect.gen(function* ownership() {
      yield* diagnostics(
        category,
        boundary,
        'import "@rat-king/lexicon"; import "@rat-king/envelope";',
        2,
        "packages/capability/test/probe.ts"
      );
      yield* diagnostics(
        category,
        boundary,
        'import "../../../stacks/nest/stack.ts";',
        0,
        "packages/alchemy-nest/test/probe.ts"
      );
    })
);

it.effect(
  "Board may build aggregates with the domain DSL, not install Alchemy providers",
  () =>
    Effect.gen(function* board() {
      const file = "packages/board-domain/src/probe.ts";
      yield* diagnostics(
        category,
        provider,
        'import { Aggregate } from "@alchemy.run/domain";',
        0,
        file
      );
      yield* diagnostics(
        category,
        provider,
        'import "alchemy/Cloudflare"; import "@alchemy.run/domain/provider";',
        2,
        file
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
