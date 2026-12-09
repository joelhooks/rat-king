import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const fixtures = fileURLToPath(
  new URL("effect-checker-fixtures/", import.meta.url)
);

const baseConfig = Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.Struct({
      plugins: Schema.optional(
        Schema.Array(
          Schema.Struct({
            diagnosticSeverity: Schema.optional(
              Schema.Record(Schema.String, Schema.String)
            ),
            name: Schema.String,
          })
        )
      ),
    }),
  })
);

const rulesWithTs2375 = new Set([
  "missingEffectContext",
  "missingEffectError",
  "missingLayerContext",
]);

const fixtureSuffix = ".ts.txt";

const diagnosticHeader =
  /^(?:(?<file>.+)\(\d+,\d+\): )?(?<severity>\w+) (?<code>TS\d+): /mu;

const diagnosticBoundary = /(?=^(?:.+\(\d+,\d+\): )?\w+ TS\d+: )/mu;

const effectRule = / effect\((?<rule>\w+)\)$/u;

const byName = (a: string, b: string) => a.localeCompare(b);

it.effect(
  "patched tsc reports every configured Effect error and no clean-control diagnostics",
  () =>
    Effect.gen(function* checkerCanary() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const base = path.join(root, "tsconfig.base.json");

      const config = yield* Schema.decodeEffect(baseConfig)(
        yield* fs.readFileString(base)
      );

      const severities = config.compilerOptions.plugins?.find(
        ({ name }) => name === "@effect/language-service"
      )?.diagnosticSeverity;

      if (!severities) {
        throw new Error(
          "tsconfig.base.json is missing @effect/language-service diagnosticSeverity"
        );
      }

      const files = (yield* fs.readDirectory(fixtures)).filter((file) =>
        file.endsWith(fixtureSuffix)
      );

      const planted = files
        .filter((file) => file !== `clean${fixtureSuffix}`)
        .map((file) => file.slice(0, -fixtureSuffix.length));

      const configured = Object.keys(severities).filter(
        (rule) => severities[rule] === "error"
      );

      expect(files, "Missing clean.ts.txt control").toContain("clean.ts.txt");
      expect(
        planted.filter((rule) => !configured.includes(rule)).toSorted(byName),
        "Planted rules no longer set to error in tsconfig.base.json"
      ).toEqual([]);
      expect(
        configured.filter((rule) => !planted.includes(rule)).toSorted(byName),
        "New error rules need a matching <rule>.ts.txt fixture"
      ).toEqual([]);

      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "rk-checker-" });
      const project = path.join(temp, "tsconfig.json");

      yield* fs.symlink(
        path.join(root, "node_modules"),
        path.join(temp, "node_modules")
      );

      yield* fs.writeFileString(
        project,
        JSON.stringify({ extends: base, include: ["*.mts"] })
      );

      for (const file of files) {
        yield* fs.copyFile(
          path.join(fixtures, file),
          path.join(temp, `${file.slice(0, -fixtureSuffix.length)}.mts`)
        );
      }

      const child = yield* spawner.spawn(
        ChildProcess.make(
          "pnpm",
          ["exec", "tsc", "--noEmit", "--pretty", "false", "-p", project],
          { cwd: root }
        )
      );

      const { code, stderr, stdout } = yield* Effect.all(
        {
          code: child.exitCode,
          stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        },
        { concurrency: "unbounded" }
      );

      const actual = stdout
        .trim()
        .split(diagnosticBoundary)
        .map((block) => {
          const header = diagnosticHeader.exec(block);

          if (header?.index !== 0 || !header.groups) {
            return block;
          }

          const { file, severity, code: diagnostic } = header.groups;
          const rule = effectRule.exec(block.trimEnd())?.groups?.rule;

          return `${file === undefined ? "<project>" : path.basename(file)}: ${severity} ${rule ?? diagnostic}`;
        });

      const expected = configured.flatMap((rule) => {
        const effect = `${rule}.mts: error ${rule}`;

        return rulesWithTs2375.has(rule)
          ? [effect, `${rule}.mts: error TS2375`]
          : [effect];
      });

      expect(stderr, "Checker stderr").toBe("");
      expect(actual.toSorted(byName), "Diagnostics by fixture").toEqual(
        expected.toSorted(byName)
      );
      expect(code, "Planted Effect errors must fail tsc").toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);
