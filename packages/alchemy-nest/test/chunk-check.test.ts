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
import contextlib, http.client, io, json, os, re, subprocess, sys, time, urllib.error, urllib.parse, urllib.request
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
    assert argv[-1] == case['unit'], argv
    started = int((100000.0 - case['age']) * 1000000)
    return subprocess.CompletedProcess(argv, 0, f"ActiveState={case['state']}\nExecMainStartTimestampMonotonic={started}\nInvocationID={case['start']}\n", '')
subprocess.run = systemctl
root = '/buckets/hosted-cells'
files = {root + '/' + name: list(chunks) for name, chunks in case['files'].items()}
gone, broken = set(case['gone']), set(case['broken'])
methods, first_listing, errors, asked, reads = set(), [], {}, [], []
def refuse(url, code): raise urllib.error.HTTPError(url, code, 'refused', {}, None)
def folder(path): return path == root or any(name.startswith(path + '/') for name in files)
def size_of(chunk): return abs(case['sizes'].get(chunk, 9))
def listed(chunk): return {'file_id': chunk} if case['sizes'].get(chunk, 9) < 0 else {'file_id': chunk, 'size': size_of(chunk)}
def metadata(path):
    entry = {'FullPath': path, 'Mode': 1 << 31 if folder(path) else 432}
    if path in files: entry.update({'FileSize': 9, 'Mtime': 'then', 'chunks': [listed(chunk) for chunk in files[path]] or None})
    return entry
def settle():
    if first_listing: return
    first_listing.append(True)
    for name, change in case['races'].items():
        path = root + '/' + name
        gone.update(files.get(path, []))
        if change is None: files.pop(path, None)
        else: files[path] = [change]
class Reply:
    def __init__(self, body=b'', length=None, tail=None):
        self.body, self.at, self.tail = body, 0, tail
        self.headers = {'Content-Length': str(len(body) if length is None else length)}
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self, limit):
        piece = self.body[self.at:self.at + limit]
        self.at += len(piece)
        if not piece and self.tail: raise self.tail
        return piece
def answer(value): return Reply(json.dumps(value).encode())
def broken_answer(url, size, head):
    kind = case['answer']
    if kind == 'silent' or kind == 'stall' and head: raise TimeoutError('timed out')
    if kind == '500' or head: refuse(url, 500)
    return Reply(bytes(size - 600), size, {'short': None, 'reset': ConnectionResetError('reset'), 'partial': http.client.IncompleteRead(b''), 'stall': TimeoutError('timed out')}[kind])
class Store:
    def open(self, request, **kwargs):
        methods.add(request.get_method())
        asked.append(request.full_url)
        if case['refusedAt'] <= len(asked) < case['refusedAt'] + case['refusals']: raise TimeoutError('timed out') if case['slow'] else urllib.error.URLError(ConnectionRefusedError(111, 'refused'))
        url = urllib.parse.urlsplit(request.full_url)
        path, query = urllib.parse.unquote(url.path), urllib.parse.parse_qs(url.query, keep_blank_values=True)
        if url.port == case['volumePort']:
            settle()
            reads.append(path[1:])
            if case['fault'] == 'volume-400': refuse(request.full_url, 400)
            size, head = size_of(path[1:]), request.get_method() == 'HEAD'
            if path[1:] in gone: refuse(request.full_url, 404)
            if path[1:] in broken and not (head and size + 1000 > 1024 * 1024):
                volume = path[1:].split(',')[0]
                errors[volume] = errors.get(volume, 0) + 1
                return broken_answer(request.full_url, size, head)
            return Reply(b'' if head else bytes(size), size)
        assert url.port == case['filerPort'], request.full_url
        if 'metadata' in query:
            if case['fault'] == 'recheck-500': refuse(request.full_url, 500)
            if case['fault'] == 'root-404' or path not in files and not folder(path): refuse(request.full_url, 404)
            return answer(metadata(path))
        path = path.rstrip('/')
        if case['fault'] == 'filer-500' and path != root: refuse(request.full_url, 500)
        if case['fault'] == 'root-404' or not folder(path) or path[len(root) + 1:] in case['unlisted']: refuse(request.full_url, 404)
        children = sorted({name[len(path) + 1:].split('/')[0] for name in files if name.startswith(path + '/')})
        after = [name for name in children if name > query['lastFileName'][0]]
        shown = after[:min(int(query['limit'][0]), 2)]
        reply = {'Path': path, 'Entries': [metadata(path + '/' + name) for name in shown] or None, 'ShouldDisplayLoadMore': len(after) > len(shown), 'LastFileName': shown[-1] if shown else ''}
        if case['fault'] == 'stalled-cursor': reply.update({'ShouldDisplayLoadMore': True, 'LastFileName': ''})
        if case['fault'] == 'other-folder': reply['Path'] = path + '-other'
        if case['fault'] == 'stray-entry': reply['Entries'] = [metadata('/buckets/other/file')]
        return answer(reply)
urllib.request.build_opener = lambda *args: Store()
sys.argv = ['chunk-check', *case['arguments']]
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        exec(script, {'__name__': '__main__'})
    except SystemExit as result:
        code = result.code
def named(problem): return sorted(re.findall(problem + ' ' + root + r'/(.+?): ', err.getvalue()))
print(json.dumps({'code': code, 'errors': errors, 'methods': sorted(methods), 'reads': len(reads), 'named': named('MISSING CHUNK in'), 'skipped': 'NOT CHECKED: ' in err.getvalue(), 'unanswered': named('NO ANSWER FOR CHUNK in'), 'unlisted': named('UNLISTED FOLDER'), 'unreadable': named('UNREADABLE CHUNK in'),
    'record': json.loads(out.getvalue()), 'slept': clock['slept']}))
`;

const Outcome = Schema.Struct({
  code: Schema.Finite,
  errors: Schema.Record(Schema.String, Schema.Finite),
  methods: Schema.Array(Schema.String),
  named: Schema.Array(Schema.String),
  reads: Schema.Finite,
  record: Schema.StructWithRest(Schema.Struct({ checked: Schema.Boolean }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
  skipped: Schema.Boolean,
  slept: Schema.Finite,
  unanswered: Schema.Array(Schema.String),
  unlisted: Schema.Array(Schema.String),
  unreadable: Schema.Array(Schema.String),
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
  readonly answer?: string;
  readonly arguments?: readonly string[];
  readonly broken?: readonly string[];
  readonly fault?: string;
  readonly files: Readonly<Record<string, readonly string[]>>;
  readonly gone?: readonly string[];
  readonly home?: string;
  readonly now?: number;
  readonly races?: Readonly<Record<string, string | null>>;
  readonly refusals?: number;
  readonly refusedAt?: number;
  readonly sizes?: Readonly<Record<string, number>>;
  readonly slow?: boolean;
  readonly start?: string;
  readonly state?: string;
  readonly unlisted?: readonly string[];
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
        answer: "500",
        arguments: [],
        broken: [],
        fault: "none",
        filerPort: layout.ports.filer,
        gone: [],
        now: 1_800_000_000,
        races: {},
        refusals: 0,
        refusedAt: 1,
        sizes: {},
        slow: false,
        start: "first",
        state: "active",
        unit: layout.storeUnit,
        unlisted: [],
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

const Placed = Schema.Struct({
  folder: Schema.Literals(["", "a/", "a/b/", "c/"]),
  nested: Schema.Boolean,
  size: Schema.Literals([9, 9, 500_000, 1_048_000, 3_000_000, -3_000_000]),
  state: Schema.Literals(["whole", "whole", "missing", "unreadable"]),
  volume: Schema.Literals([1, 2, 3]),
});

it.effect.prop(
  "a chunk of any size that does not read back, or gets no answer, is named as such, read once, and ends the reading of its volume, while other volumes are still checked in full, including data kept on a folder's own entry",
  {
    answer: Arbitrary.schema(
      Schema.Literals(["500", "partial", "reset", "short", "silent", "stall"])
    ),
    placed: Arbitrary.schema(
      Schema.Array(Placed).check(Schema.isMinLength(1), Schema.isMaxLength(10))
    ),
  },
  ({ answer, placed }) =>
    Effect.gen(function* unreadable() {
      const items = placed.map((item, index) => ({
        ...item,
        id: `${item.volume},${index}abc`,
        name: `${item.folder}f${index}`,
      }));

      const outcome = yield* run({
        answer,
        broken: items.flatMap(({ id, state }) =>
          state === "unreadable" ? [id] : []
        ),
        files: {
          ...Object.fromEntries(
            items
              .filter(({ nested }) => nested)
              .map(({ name }): [string, readonly string[]] => [
                `${name}/inside`,
                [],
              ])
          ),
          ...Object.fromEntries(
            items.map(({ id, name }): [string, readonly string[]] => [
              name,
              [id],
            ])
          ),
        },
        gone: items.flatMap(({ id, state }) =>
          state === "missing" ? [id] : []
        ),
        sizes: Object.fromEntries(items.map(({ id, size }) => [id, size])),
      });

      const inState = (state: string) =>
        items.filter((item) => item.state === state);

      const stopped = new Set(
        inState("unreadable").map(({ volume }) => String(volume))
      );

      expect(outcome.errors).toEqual(
        Object.fromEntries([...stopped].map((volume) => [volume, 1]))
      );
      const silent = answer === "silent" || answer === "stall";

      const failed = silent ? outcome.unanswered : outcome.unreadable;

      expect(silent ? outcome.unreadable : outcome.unanswered).toEqual([]);
      expect(failed).toHaveLength(stopped.size);
      expect(inState("unreadable").map(({ name }) => name)).toEqual(
        expect.arrayContaining([...failed])
      );
      expect(inState("missing").map(({ name }) => name)).toEqual(
        expect.arrayContaining([...outcome.named])
      );
      expect(outcome.named).toEqual(
        expect.arrayContaining(
          inState("missing")
            .filter(({ volume }) => !stopped.has(String(volume)))
            .map(({ name }) => name)
        )
      );
      expect(outcome.code).toBe(
        inState("whole").length === items.length ? 0 : 1
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 60 } }
);

it.effect.prop(
  "a folder that exists but cannot be listed is named and fails the check, and the rest is still checked",
  {
    lost: Arbitrary.schema(Schema.Boolean),
    unlisted: Arbitrary.schema(Schema.Literals(["nodes", "cells/x"])),
  },
  ({ lost, unlisted }) =>
    Effect.gen(function* folders() {
      const outcome = yield* run({
        files: {
          "cells/x/own.json": ["1,abc"],
          "nodes/one.json": ["2,abc"],
          "wake/one.json": ["3,abc"],
        },
        gone: lost ? ["3,abc"] : [],
        unlisted: [unlisted],
      });

      expect(outcome.code).toBe(1);
      expect(outcome.unlisted).toEqual([unlisted]);
      expect(outcome.named).toEqual(lost ? ["wake/one.json"] : []);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a check that could not finish fails, does not count as a pass, and has already named what it found",
  {
    fault: Arbitrary.schema(
      Schema.Literals([
        "filer-500",
        "no-record",
        "other-folder",
        "recheck-500",
        "refused-twice",
        "root-404",
        "stalled-cursor",
        "store-not-active",
        "stray-entry",
        "volume-400",
      ])
    ),
  },
  ({ fault }) =>
    Effect.gen(function* unfinished() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const files = { "early.json": ["2,abc"], "nodes/one.json": ["1,abc"] };

      const lost = new Map([
        ["filer-500", ["2,abc"]],
        ["recheck-500", ["1,abc"]],
      ]);

      const failed = yield* run({
        fault,
        files,
        gone: lost.get(fault) ?? [],
        home: fault === "no-record" ? "/dev/null" : home,
        refusals: fault === "refused-twice" ? 2 : 0,
        state: fault === "store-not-active" ? "deactivating" : "active",
      });

      expect(failed.code).toBe(1);
      expect(failed.record).toMatchObject({ checked: false });
      expect(failed.named).toEqual(fault === "filer-500" ? ["early.json"] : []);
      expect(fault === "no-record" ? failed.reads : 0).toBe(0);
      expect((yield* run({ files, home })).record).toMatchObject({
        checked: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 } }
);

it.effect.prop(
  "one refused connection anywhere in a check, or one slow answer from the filer, does not fail it",
  {
    refusedAt: Arbitrary.schema(Schema.Literals([1, 2, 3])),
    slow: Arbitrary.schema(Schema.Boolean),
  },
  ({ refusedAt, slow }) =>
    Effect.gen(function* refusedOnce() {
      const outcome = yield* run({
        files: { "nodes/one.json": ["1,abc"] },
        refusals: 1,
        refusedAt,
        slow: slow && refusedAt < 3,
      });

      expect(outcome.record).toMatchObject({ checked: true, missing: 0 });
      expect(outcome.code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);

const day = 86_400;

const week = 7 * day;

const Data = Schema.Literals([
  "whole",
  "missing",
  "unreadable",
  "silent",
  "set-aside",
]);

const Step = Schema.Union([
  Schema.TaggedStruct("Tick", {}),
  Schema.TaggedStruct("AskNow", {}),
  Schema.TaggedStruct("Wait", {
    seconds: Schema.Literals([30, 3600, day - 3600, day, week - 3600, week]),
  }),
  Schema.TaggedStruct("RestartStore", {}),
  Schema.TaggedStruct("DataBecomes", { data: Data }),
  Schema.TaggedStruct("SpoilRecord", {
    errors: Schema.Literals([
      "not json",
      "[]",
      '{"1":5}',
      '{"1":{"at":0,"chunk":"1,abc","fault":[],"until":9e9}}',
      '{"1":{"at":0,"chunk":5,"fault":"unreadable","until":9e9}}',
      '{"1":{"at":0,"chunk":"1,abc","fault":"unreadable","until":"9"}}',
    ]),
  }),
]);

const Failing = Schema.Union([
  Schema.Struct({
    data: Schema.Literal("unreadable"),
    seconds: Schema.Literals([day - 3600, day]),
  }),
  Schema.Struct({
    data: Schema.Literal("silent"),
    seconds: Schema.Literals([2400, 3600]),
  }),
]);

type Fault = "unanswered" | "unreadable";

interface Model {
  data: typeof Data.Type;
  held:
    | { readonly fault: Fault; readonly start: number; readonly until: number }
    | undefined;
  now: number;
  passed: { readonly at: number; readonly start: number } | undefined;
  start: number;
  startedAt: number;
}

const newModel = (): Model => ({
  data: "whole",
  held: undefined,
  now: 1_800_000_000,
  passed: undefined,
  start: 1,
  startedAt: 1_800_000_000,
});

interface Real {
  readonly home: string;
}

const faultOf = new Map<typeof Data.Type, Fault>([
  ["silent", "unanswered"],
  ["unreadable", "unreadable"],
]);

const isDue = (model: Model, asked: boolean) =>
  asked ||
  model.passed === undefined ||
  model.passed.start !== model.start ||
  model.now - model.passed.at >= week;

const predict = (model: Model, asked: boolean) => {
  const due = isDue(model, asked);
  const settling = due ? Math.max(0, 300 - (model.now - model.startedAt)) : 0;
  const reading = model.now + settling;
  const last = model.held?.start === model.start ? model.held : undefined;
  const held = last !== undefined && reading < last.until ? last : undefined;
  const fault = held?.fault ?? faultOf.get(model.data);
  const first = fault === "unanswered" && last?.fault !== "unanswered";

  return {
    due,
    fault: due ? fault : undefined,
    held: fault && {
      fault,
      start: model.start,
      until: reading + (first ? 3000 : day),
    },
    lost: due && fault === undefined && model.data === "missing",
    reads: due && held === undefined,
    settling,
  };
};

const tick = Effect.fn("Test.chunkCheck.tick")(function* tick(
  model: Model,
  real: Real,
  asked: boolean
) {
  const outcome = yield* run({
    age: model.now - model.startedAt,
    answer: model.data === "silent" ? "silent" : "500",
    arguments: asked ? ["--now"] : [],
    broken: faultOf.has(model.data) ? ["1,abc"] : [],
    files: {
      [`${model.data === "set-aside" ? "quarantine-20260102" : "nodes"}/one.json`]:
        ["1,abc"],
      "nodes/two.json": ["1,def"],
    },
    gone: model.data === "missing" ? ["1,abc"] : [],
    home: real.home,
    now: model.now,
    start: `start${model.start}`,
  });

  const { due, fault, held, lost, reads, settling } = predict(model, asked);
  const named = model.data === "set-aside" ? [] : ["nodes/one.json"];

  expect(outcome.record.checked).toBe(due);
  expect(outcome.code).toBe(fault || lost ? 1 : 0);
  expect(outcome.named).toEqual(lost ? named : []);
  expect(outcome.unanswered).toEqual(fault === "unanswered" ? named : []);
  expect(outcome.unreadable).toEqual(fault === "unreadable" ? named : []);
  expect(outcome.skipped).toBe(fault !== undefined);
  expect(outcome.reads > 0).toBe(reads);
  expect(outcome.errors).toEqual(reads && fault ? { "1": 1 } : {});
  expect(outcome.slept).toBeGreaterThanOrEqual(settling);
  model.now += outcome.slept;

  if (due) {
    model.passed =
      fault || lost ? undefined : { at: model.now, start: model.start };
  }

  if (reads) {
    model.held = held;
  }
});

const spoil = Effect.fn("Test.chunkCheck.spoil")(function* spoil(
  model: Model,
  real: Real,
  errors: string
) {
  const fs = yield* FileSystem.FileSystem;
  const folder = `${real.home}/.local/state/storage-maintenance`;

  yield* fs.makeDirectory(folder, { recursive: true });
  yield* fs.writeFileString(
    `${folder}/${layout.storeUnit}.chunk-check.json`,
    `{"start":"start${model.start}","passedAt":"never","errors":${errors}}`
  );
  model.passed = undefined;
  model.held = undefined;
});

const stepCommand = (step: typeof Step.Type): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.chunkCheck.step")(
    function* runStep(model: Model, real: Real) {
      yield* Match.value(step).pipe(
        Match.tagsExhaustive({
          AskNow: () => tick(model, real, true),
          DataBecomes: ({ data }) =>
            Effect.sync(() => {
              model.data = data;
            }),
          RestartStore: () =>
            Effect.sync(() => {
              model.start += 1;
              model.startedAt = model.now;
            }),
          SpoilRecord: ({ errors }) => spoil(model, real, errors),
          Tick: () => tick(model, real, false),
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
  "ticks check once after each store start, once the store has settled, then weekly, or when asked, and fail until every chunk has been read back, but a volume that failed a read is left alone for a day, or 50 minutes after its first silence, unless the store restarts or the record is lost",
  {
    failing: Arbitrary.schema(Failing),
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(4), Schema.isMaxLength(12))
    ),
  },
  ({ failing, steps }) =>
    Effect.gen(function* schedule() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: newModel(),
            real: { home },
          }),
          [
            ...steps,
            { _tag: "DataBecomes" as const, data: failing.data },
            { _tag: "RestartStore" as const },
            { _tag: "Wait" as const, seconds: failing.seconds },
            { _tag: "Wait" as const, seconds: 3600 as const },
            { _tag: "DataBecomes" as const, data: "set-aside" as const },
          ]
            .flatMap((step) => [step, { _tag: "Tick" as const }])
            .map(stepCommand)
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 } }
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

  const hours = Array.from({ length: 17 }, (_, index) => index + 6);

  expect(ticks.map((at) => Math.floor(at / 60))).toEqual(
    expect.arrayContaining(hours)
  );
});

it("the check only runs against a running store, within its limits, is not marked failed when it is told to stop, and never catches up on a missed tick", () => {
  const service = chunkCheckUnit(host.home, "/example.py", [], layout);

  expect(service).toMatchObject({ enabled: false, started: false });
  expect(lines(service, "Requisite")).toEqual([layout.storeUnit]);
  expect(lines(service, "Type")).toEqual(["oneshot"]);
  expect(lines(service, "MemoryMax")).toEqual(["128M"]);
  expect(lines(service, "CPUQuota")).toEqual(["10%"]);
  expect(lines(service, "SuccessExitStatus")).toEqual(["SIGTERM"]);
  expect(lines(chunkCheckTimer(host.home, [], layout), "Persistent")).toEqual([
    "false",
  ]);
});
