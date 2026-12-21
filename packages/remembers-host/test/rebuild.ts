import { isBuiltin } from "node:module";

import { Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { buildSync } from "esbuild";
import { expect } from "vitest";

import type { replay } from "./retained.ts";

const workspace = `${import.meta.dirname}/../../..`;

const compile = (directory: string, contents: string) =>
  Effect.try(() =>
    buildSync({
      absWorkingDir: directory,
      bundle: true,
      format: "cjs",
      logLevel: "silent",
      metafile: true,
      outfile: "run.cjs",
      platform: "node",
      stdin: { contents, loader: "ts", resolveDir: directory },
      target: "node24",
    })
  );

const runNode = Effect.fn("Fixture.runNode")(function* runNode(
  root: string,
  args: readonly string[]
) {
  const processes = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = yield* processes.spawn(
    ChildProcess.make(process.execPath, ["--no-global-search-paths", ...args], {
      cwd: root,
    })
  );

  const run = yield* Effect.all(
    {
      code: child.exitCode,
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
    },
    { concurrency: "unbounded" }
  );

  expect(run.code, run.stderr + run.stdout).toBe(0);

  return run.stdout;
});

const boot = (root: string, file: string) =>
  runNode(root, [file]).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown)))
  );

export const rebuild = Effect.fn("Fixture.rebuild")(function* rebuild(
  root: string,
  retained: Effect.Success<ReturnType<typeof replay>>
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const modules = `${directory}/node_modules`;

  for (const name of ["lexicon", "remembers"]) {
    const dest = `${modules}/@rat-king/${name}`;
    yield* fs.makeDirectory(dest, { recursive: true });
    yield* fs.copy(
      `${workspace}/packages/${name}/package.json`,
      `${dest}/package.json`
    );
    yield* fs.copy(`${workspace}/packages/${name}/src`, `${dest}/src`);
  }

  yield* fs.copy(
    `${workspace}/packages/remembers/adapters`,
    `${modules}/@rat-king/remembers/adapters`
  );
  yield* fs.makeDirectory(`${modules}/@effect`);
  yield* fs.makeDirectory(`${modules}/@types`);

  for (const [dep, path] of [
    ["effect", "node_modules/effect"],
    ["@types/node", "node_modules/@types/node"],
    ["@effect/platform-node", "node_modules/@effect/platform-node"],
    ["@atproto", "packages/lexicon/node_modules/@atproto"],
    ["multiformats", "packages/lexicon/node_modules/multiformats"],
  ] as const) {
    yield* fs.symlink(
      yield* fs.realPath(`${workspace}/${path}`),
      `${modules}/${dep}`
    );
  }

  yield* fs.copy(
    `${import.meta.dirname}/retained.ts`,
    `${directory}/retained.ts`
  );
  yield* fs.copy(`${import.meta.dirname}/cold.ts`, `${directory}/cold.ts`);

  const manifest = Schema.decodeEffect(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
  );

  const dependencies = new Map<string, string>();

  for (const name of [
    "effect",
    "@effect/platform-node",
    "@rat-king/lexicon",
    "@rat-king/remembers",
  ]) {
    const { version } = yield* manifest(
      yield* fs.readFileString(`${modules}/${name}/package.json`)
    );

    dependencies.set(name, version);
  }

  yield* fs.writeFileString(
    `${directory}/package.json`,
    JSON.stringify({
      dependencies: Object.fromEntries(dependencies),
      type: "module",
    })
  );

  yield* runNode(directory, [
    yield* fs.realPath(`${workspace}/node_modules/typescript/bin/tsc`),
    "--ignoreConfig",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--module",
    "NodeNext",
    "--allowImportingTsExtensions",
    "--types",
    "node",
    "cold.ts",
  ]);

  const entry =
    'import { start } from "./cold.ts"; import { application } from "./retained.ts"; const app = application();';

  const missing = yield* Effect.flip(
    compile(directory, 'import "@rat-king/remembers-host";')
  );

  expect(String(missing.cause)).toContain(
    'Could not resolve "@rat-king/remembers-host"'
  );

  yield* compile(
    directory,
    `${entry} app.timers.set(1, () => { app.effects.send += 1; }); start(app);`
  );
  const late = yield* boot(root, `${directory}/run.cjs`);
  expect(late).toMatchObject({ result: { effects: { send: 1 } } });

  const { metafile } = yield* compile(directory, `${entry} start(app);`);
  const inputs = Object.keys(metafile.inputs);
  expect(inputs.some((file) => file.endsWith("/remembers/src/recall.ts"))).toBe(
    true
  );
  expect(inputs.some((file) => file.includes("remembers-host"))).toBe(false);

  for (const output of Object.values(metafile.outputs)) {
    expect(output.imports.every(({ path }) => isBuiltin(path))).toBe(true);
  }

  const expected = {
    background: [],
    result: {
      actions: [],
      effects: { model: 0, poll: 0, send: 0, wake: 0 },
      plan: [],
      queue: "absent",
      retained,
      route: "absent",
      subscription: "absent",
      timers: 0,
    },
  };

  expect(late).not.toEqual(expected);
  yield* fs.copy(`${directory}/run.cjs`, `${root}/run.cjs`);
  expect(yield* boot(root, `${root}/run.cjs`)).toEqual(expected);
});
