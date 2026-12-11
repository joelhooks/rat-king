import { fileURLToPath } from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Option } from "effect";
import { expect } from "vitest";

it.effect(
  "keeps the standalone systemd credential reader byte-identical to the canonical source",
  () =>
    Effect.gen(function* credentialCopy() {
      const fs = yield* FileSystem.FileSystem;
      const canonical = "packages/ratking-client/src/systemd-credentials.ts";
      const nest = "packages/alchemy-nest/src/systemd-credentials.ts";
      const root = new URL("../../../", import.meta.url);
      const fix = `Copy the canonical ${canonical} to ${nest}.`;

      const source = yield* fs.readFile(
        fileURLToPath(new URL(canonical, root))
      );

      const copy = yield* fs
        .readFile(fileURLToPath(new URL(nest, root)))
        .pipe(Effect.option);

      expect(copy, fix).toEqual(Option.some(source));
    }).pipe(Effect.provide(NodeFileSystem.layer))
);
