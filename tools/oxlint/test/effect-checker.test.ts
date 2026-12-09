import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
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
            ignoreEffectErrorsInTscExitCode: Schema.optional(Schema.Boolean),
            name: Schema.String,
          })
        )
      ),
    }),
  })
);

const workspaceConfig = Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.optional(
      Schema.Struct({ plugins: Schema.optional(Schema.Unknown) })
    ),
    extends: Schema.optional(Schema.String),
  })
);

const manifest = Schema.fromJsonString(
  Schema.Struct({
    scripts: Schema.Struct({ check: Schema.String, typecheck: Schema.String }),
  })
);

const tsc = "tsc";

const checkFlags = ["--noEmit", "-p"];

const checkPrefix = `${[tsc, ...checkFlags].join(" ")} `;

const projectPath = /^[\w./-]+\.json$/u;

const normalizeJsonc = (source: string) => {
  const scanner = createScanner(true, undefined, source);
  const tokens: string[] = [];

  for (
    let token = scanner.scan();
    token !== SyntaxKind.EndOfFile;
    token = scanner.scan()
  ) {
    const text = scanner.getTokenText();

    if (token === SyntaxKind.CommaToken) {
      const next = scanner.lookAhead(() => scanner.scan());

      if (
        next === SyntaxKind.CloseBraceToken ||
        next === SyntaxKind.CloseBracketToken
      ) {
        continue;
      }
    }

    tokens.push(text);
  }

  return tokens.join(" ");
};

const assertGateInheritsBase = (base: string) =>
  Effect.gen(function* gateInheritsBase() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const { scripts } = yield* Schema.decodeEffect(manifest)(
      yield* fs.readFileString(path.join(root, "package.json"))
    );

    expect(
      scripts.check.split("&&").map((step) => step.trim()),
      "pnpm check must run pnpm typecheck"
    ).toContain("pnpm typecheck");

    const checked = new Set([base]);

    for (const step of scripts.typecheck.split("&&")) {
      const command = step.trim();
      const project = command.slice(checkPrefix.length);

      if (!command.startsWith(checkPrefix) || !projectPath.test(project)) {
        throw new Error(
          `pnpm typecheck must use ${checkPrefix}<tsconfig.json>; found: ${command}`
        );
      }

      const chain = new Set<string>();
      let file = path.resolve(root, project);

      while (!checked.has(file)) {
        const name = path.relative(root, file);

        if (chain.has(file)) {
          throw new Error(`${project}: cyclic tsconfig inheritance at ${name}`);
        }

        chain.add(file);

        const config = yield* Schema.decodeEffect(workspaceConfig)(
          normalizeJsonc(yield* fs.readFileString(file))
        );

        if (config.compilerOptions?.plugins !== undefined) {
          throw new Error(
            `${name}: compilerOptions.plugins shadows tsconfig.base.json`
          );
        }

        const parent = config.extends;

        if (
          parent === undefined ||
          !(parent.startsWith("./") || parent.startsWith("../"))
        ) {
          throw new Error(
            `${project}: ${name} must extend tsconfig.base.json through relative paths`
          );
        }

        file = path.resolve(path.dirname(file), parent);
      }

      for (const inherited of chain) {
        checked.add(inherited);
      }
    }
  });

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

      yield* assertGateInheritsBase(base);

      const config = yield* Schema.decodeEffect(baseConfig)(
        normalizeJsonc(yield* fs.readFileString(base))
      );

      const plugin = config.compilerOptions.plugins?.find(
        ({ name }) => name === "@effect/language-service"
      );

      const severities = plugin?.diagnosticSeverity;

      if (!severities) {
        throw new Error(
          "tsconfig.base.json is missing @effect/language-service diagnosticSeverity"
        );
      }

      expect(
        plugin.ignoreEffectErrorsInTscExitCode,
        "Effect errors must affect the tsc exit code"
      ).not.toBe(true);

      const files = yield* fs.readDirectory(fixtures);

      expect(
        files.filter((file) => !file.endsWith(fixtureSuffix)),
        "Unexpected fixture file; use the .ts.txt suffix"
      ).toEqual([]);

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
          ["exec", tsc, ...checkFlags, project, "--pretty", "false"],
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
      expect(code !== 0, "tsc exit status must match the reported errors").toBe(
        expected.some((diagnostic) => diagnostic.includes(": error "))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);
