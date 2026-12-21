import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

const binary = fileURLToPath(
  new URL("bin/oxlint", import.meta.resolve("oxlint/package.json"))
);

const generic = fileURLToPath(
  new URL("../anti-slop/index.ts", import.meta.url)
);

const effect = fileURLToPath(
  new URL("../anti-slop/effect/index.ts", import.meta.url)
);

const plugins = {
  "anti-slop": generic,
  "anti-slop-effect": effect,
  "rat-stack-boundaries": fileURLToPath(
    new URL("../../../scripts/oxlint-plugin-boundaries.ts", import.meta.url)
  ),
};

const LintOutput = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(Schema.Struct({ code: Schema.String })),
    number_of_files: Schema.Literal(1),
  })
);

const decode = Schema.decodeEffect(LintOutput);

export const fragments = { arbitrary: { runs: 5 } } as const;

export const spelling = Schema.Struct({
  gap: Schema.Literals(["", " ", "\t", "\n  "]),
  suffix: Schema.Int.check(Schema.isBetween({ maximum: 10_000, minimum: 1 })),
});

export const diagnostics = (
  category: keyof typeof plugins,
  rule: string,
  source: string,
  count: number,
  filename = "fixture.ts"
) =>
  Effect.gen(function* lintFragment() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "rk-oxlint-" });
    const config = path.join(temp, "fixture.json");
    const file = path.join(temp, filename);

    yield* fs.writeFileString(
      config,
      JSON.stringify({
        jsPlugins: [
          {
            name: category,
            specifier: plugins[category],
          },
        ],
        rules: { [`${category}/${rule}`]: "error" },
      })
    );
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, source);

    const child = yield* processSpawner.spawn(
      ChildProcess.make(process.execPath, [
        binary,
        "--config",
        config,
        "--disable-nested-config",
        "-A",
        "all",
        "--threads",
        "1",
        "--format",
        "json",
        file,
      ])
    );

    const run = yield* Effect.all(
      {
        code: child.exitCode,
        stderr: Stream.runCollect(child.stderr),
        stdout: Stream.runCollect(child.stdout),
      },
      { concurrency: "unbounded" }
    );

    const json = Buffer.concat(run.stdout).toString();

    if (run.code > 1 || json.length === 0) {
      throw new Error(
        `Oxlint runner failed (exit ${run.code}): ${Buffer.concat(run.stderr).toString()}`
      );
    }

    const output = yield* decode(json);
    expect(output.diagnostics.map(({ code }) => code)).toEqual(
      Array.from({ length: count }, () => `${category}(${rule})`)
    );
    expect(run.code).toBe(count === 0 ? 0 : 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
