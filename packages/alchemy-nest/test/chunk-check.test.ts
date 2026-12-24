import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Match, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import {
  chunkCheckScript,
  chunkCheckTimer,
  chunkCheckUnit,
} from "../src/chunk-check.ts";
import { instanceLayout } from "../src/instance.ts";
import { localExec } from "../src/local-exec.ts";
import type { UnitProps } from "../src/systemd.ts";

const fixture = String.raw`
import contextlib, io, json, os, re, subprocess, sys, time, urllib.error, urllib.parse, urllib.request
script, case = sys.argv[1], json.loads(sys.argv[2])
os.environ['HOME'] = case['home']
clock = {'mono': 100000.0, 'wall': case['now'], 'slept': 0.0}
def sleep(seconds):
    clock['mono'] += seconds
    clock['wall'] += seconds
    clock['slept'] += seconds
time.sleep = sleep
time.monotonic = lambda: clock['mono']
time.time = lambda: clock['wall']
def systemctl(argv, **kwargs):
    started = int((100000.0 - case['age']) * 1000000)
    return subprocess.CompletedProcess(argv, 0, f"ActiveState={case['state']}\nExecMainStartTimestampMonotonic={started}\nInvocationID={case['start']}\n", '')
subprocess.run = systemctl
root = '/buckets/hosted-cells'
files = {root + '/' + name: list(chunks) for name, chunks in case['files'].items()}
gone = set(case['gone'])
methods, first_listing = set(), []
def refuse(url, code): raise urllib.error.HTTPError(url, code, 'refused', {}, None)
def metadata(path): return {'FullPath': path, 'Mode': 432, 'FileSize': 9, 'Mtime': 'then', 'chunks': [{'file_id': chunk} for chunk in files[path]] or None}
def settle():
    if first_listing: return
    first_listing.append(True)
    for name, change in case['races'].items():
        path = root + '/' + name
        gone.update(files.get(path, []))
        if change is None: files.pop(path, None)
        else: files[path] = [change]
class Reply:
    def __init__(self, value=None): self.body = json.dumps(value).encode()
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self, limit): return self.body
class Store:
    def open(self, request, **kwargs):
        methods.add(request.get_method())
        url = urllib.parse.urlsplit(request.full_url)
        path, query = urllib.parse.unquote(url.path), urllib.parse.parse_qs(url.query, keep_blank_values=True)
        if url.port == case['volumePort']:
            settle()
            if case['volumeCode'] != 200: refuse(request.full_url, case['volumeCode'])
            if request.get_method() != 'HEAD' or path[1:] in gone: refuse(request.full_url, 404)
            return Reply()
        if 'metadata' in query:
            if path not in files: refuse(request.full_url, 404)
            return Reply(metadata(path))
        path = path.rstrip('/')
        children = sorted({name[len(path) + 1:].split('/')[0] for name in files if name.startswith(path + '/')})
        if not children and path != root: refuse(request.full_url, 404)
        after = [name for name in children if name > query['lastFileName'][0]]
        shown = after[:min(int(query['limit'][0]), 2)]
        entries = [metadata(path + '/' + name) if path + '/' + name in files else {'FullPath': path + '/' + name, 'Mode': 1 << 31} for name in shown]
        return Reply({'Path': path, 'Entries': entries or None, 'ShouldDisplayLoadMore': len(after) > len(shown), 'LastFileName': shown[-1] if shown else ''})
urllib.request.build_opener = lambda *args: Store()
sys.argv = ['chunk-check']
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        exec(script, {'__name__': '__main__'})
    except SystemExit as result:
        code = result.code
print(json.dumps({'code': code, 'methods': sorted(methods), 'named': sorted(re.findall(r'MISSING CHUNK in ' + root + r'/(.+?): ', err.getvalue())),
    'record': json.loads(out.getvalue().splitlines()[-1]), 'slept': clock['slept']}))
`;

const Outcome = Schema.Struct({
  code: Schema.Finite,
  methods: Schema.Array(Schema.String),
  named: Schema.Array(Schema.String),
  record: Schema.StructWithRest(Schema.Struct({ checked: Schema.Boolean }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
  slept: Schema.Finite,
});

const host = {
  dataRoot: "/srv/example/cells",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const layout = instanceLayout(host, {});

const run = (input: {
  readonly age?: number;
  readonly files: Readonly<Record<string, readonly string[]>>;
  readonly gone?: readonly string[];
  readonly home?: string;
  readonly now?: number;
  readonly races?: Readonly<Record<string, string | null>>;
  readonly start?: string;
  readonly state?: string;
  readonly volumeCode?: number;
}) =>
  Effect.gen(function* check() {
    const shell = yield* localExec;
    const fs = yield* FileSystem.FileSystem;

    const result = yield* shell.exec([
      "python3",
      "-c",
      fixture,
      chunkCheckScript(layout, "hosted-cells"),
      JSON.stringify({
        age: 4000,
        gone: [],
        now: 1_800_000_000,
        races: {},
        start: "first",
        state: "active",
        volumeCode: 200,
        volumePort: layout.ports.volume,
        ...input,
        home: input.home ?? (yield* fs.makeTempDirectoryScoped()),
      }),
    ]);

    expect(result.code, result.stdout).toBe(0);

    return yield* Schema.decodeEffect(Schema.fromJsonString(Outcome))(
      result.stdout
    );
  }).pipe(Effect.scoped);

const StoredFile = Schema.Struct({
  chunks: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 0 })),
  fate: Schema.Literals([
    "whole",
    "whole",
    "torn",
    "deleted",
    "rewritten",
    "rewritten-torn",
  ]),
  folder: Schema.Literals([
    "",
    "cells/a:b/",
    "cells/deep/er/",
    "nodes/",
    "fleet/",
    "old-quarantine-20260102/",
    "quarantine-20260102/kept/",
    "cells/quarantine-20260102/",
    "quarantine-notes/",
  ]),
});

const rewrites = new Map([
  ["deleted", null],
  ["rewritten", "9000,fffe"],
  ["rewritten-torn", "9000,fffd"],
]);

const tornIds = (fate: string, ids: readonly string[]) =>
  fate === "torn" ? ids.slice(-1) : [];

const kept = (folder: string) =>
  /^(?:old-)?quarantine-20260102\//u.test(folder);

it.effect.prop(
  "the check fails and names exactly the files whose data is gone, across folders and pages, and ignores set-aside files and files that changed under it",
  {
    stored: Arbitrary.schema(
      Schema.Array(StoredFile).check(Schema.isMaxLength(9))
    ),
  },
  ({ stored }) =>
    Effect.gen(function* names() {
      const items = stored.map((file, index) => ({
        ...file,
        ids: Array.from(
          { length: file.chunks },
          (_, chunk) => `${index + 1},${chunk}abc`
        ),
        name: `${file.folder}f ${index}%.json`,
      }));

      const outcome = yield* run({
        files: Object.fromEntries(items.map(({ ids, name }) => [name, ids])),
        gone: [
          "9000,fffd",
          ...items.flatMap(({ fate, ids }) => tornIds(fate, ids)),
        ],
        races: Object.fromEntries(
          items
            .filter(({ chunks, fate }) => chunks > 0 && rewrites.has(fate))
            .map(({ fate, name }) => [name, rewrites.get(fate) ?? null])
        ),
      });

      const lost = items
        .filter(
          ({ chunks, fate, folder }) =>
            chunks > 0 &&
            !kept(folder) &&
            (fate === "torn" || fate === "rewritten-torn")
        )
        .map(({ name }) => name)
        .toSorted();

      expect(outcome.named).toEqual(lost);
      expect(outcome.code).toBe(lost.length > 0 ? 1 : 0);
      expect(outcome.record).toMatchObject({
        checked: true,
        missing: lost.length,
      });
      expect(outcome.methods).not.toContain("DELETE");
      expect(["GET", "HEAD"]).toEqual(
        expect.arrayContaining([...outcome.methods])
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 60 } }
);

it.effect.prop(
  "a check that could not finish fails, and does not count as a pass",
  {
    reason: Arbitrary.schema(
      Schema.Literals(["volume-error", "store-not-active"])
    ),
    volumeCode: Arbitrary.schema(Schema.Literals([400, 500, 503])),
  },
  ({ reason, volumeCode }) =>
    Effect.gen(function* unfinished() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const files = { "nodes/one.json": ["1,abc"] };

      const failed = yield* run({
        files,
        home,
        ...(reason === "volume-error"
          ? { volumeCode }
          : { state: "deactivating" }),
      });

      expect(failed.code).toBe(1);
      expect(failed.record).toMatchObject({ checked: false });
      expect((yield* run({ files, home })).record).toMatchObject({
        checked: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

const week = 7 * 86_400;

const Step = Schema.Union([
  Schema.TaggedStruct("Tick", {}),
  Schema.TaggedStruct("Wait", {
    seconds: Schema.Literals([30, 3600, 86_400, week - 3600, week]),
  }),
  Schema.TaggedStruct("RestartStore", {}),
  Schema.TaggedStruct("LoseOrRestoreData", {}),
]);

interface Model {
  now: number;
  passed: { readonly at: number; readonly start: number } | undefined;
  start: number;
  startedAt: number;
  torn: boolean;
}

interface Real {
  readonly home: string;
}

const tick = Effect.fn("Test.chunkCheck.tick")(function* tick(
  model: Model,
  real: Real
) {
  const outcome = yield* run({
    age: model.now - model.startedAt,
    files: { "nodes/one.json": ["1,abc"] },
    gone: model.torn ? ["1,abc"] : [],
    home: real.home,
    now: model.now,
    start: `start${model.start}`,
  });

  const due =
    model.passed === undefined ||
    model.passed.start !== model.start ||
    model.now - model.passed.at >= week;

  const settling = due ? Math.max(0, 300 - (model.now - model.startedAt)) : 0;

  expect(outcome.record.checked).toBe(due);
  expect(outcome.code).toBe(due && model.torn ? 1 : 0);
  expect(outcome.slept).toBeGreaterThanOrEqual(settling);
  model.now += outcome.slept;

  if (due) {
    model.passed = model.torn
      ? undefined
      : { at: model.now, start: model.start };
  }
});

const stepCommand = (step: typeof Step.Type): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.chunkCheck.step")(
    function* runStep(model: Model, real: Real) {
      yield* Match.value(step).pipe(
        Match.tagsExhaustive({
          LoseOrRestoreData: () =>
            Effect.sync(() => {
              model.torn = !model.torn;
            }),
          RestartStore: () =>
            Effect.sync(() => {
              model.start += 1;
              model.startedAt = model.now;
            }),
          Tick: () => tick(model, real),
          Wait: ({ seconds }) =>
            Effect.sync(() => {
              model.now += seconds;
            }),
        })
      );
    },
    Effect.provide(NodeServices.layer),
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () => JSON.stringify(step),
});

it.effect.prop(
  "ticks check once after each store start, once the store has settled, then weekly, and keep failing until the data is back",
  {
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(6), Schema.isMaxLength(16))
    ),
  },
  ({ steps }) =>
    Effect.gen(function* schedule() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: {
              now: 1_800_000_000,
              passed: undefined,
              start: 1,
              startedAt: 1_800_000_000,
              torn: false,
            },
            real: { home },
          }),
          steps
            .flatMap((step) => [step, { _tag: "Tick" as const }])
            .map(stepCommand)
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);

const lines = (unit: UnitProps, wanted: string) =>
  unit.sections
    .flatMap((section) => section.lines)
    .flatMap(([key, value]) => (key === wanted ? [value] : []));

it("no tick starts, or can still be running, between 1:00 and 5:45 AM Pacific, and the working day has one an hour", () => {
  const calendar = lines(chunkCheckTimer(host.home, [], layout), "OnCalendar");

  const parsed =
    /^\*-\*-\* (?<hours>[\d,.]+):(?<at>\d{2}):00 America\/Los_Angeles$/u.exec(
      calendar.join("\n")
    )?.groups;

  const ticks = (parsed?.hours ?? "").split(",").flatMap((part) => {
    const [first = 0, last = first] = part.split("..").map(Number);

    return Array.from(
      { length: last - first + 1 },
      (_, index) => (first + index) * 60 + Number(parsed?.at)
    );
  });

  const [limit = ""] = lines(
    chunkCheckUnit(host.home, "/example.py", [], layout),
    "TimeoutStartSec"
  );

  const longest = Number(limit.replace(/min$/u, ""));

  expect(longest).toBeGreaterThan(5);
  expect(ticks.filter((at) => at < 5 * 60 + 45 && at + longest > 60)).toEqual(
    []
  );

  const day = Array.from({ length: 17 }, (_, index) => index + 6);

  expect(ticks.map((at) => Math.floor(at / 60))).toEqual(
    expect.arrayContaining(day)
  );
});
