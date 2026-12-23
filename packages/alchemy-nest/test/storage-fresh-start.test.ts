import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import { renderMaintenanceScript } from "../src/index.ts";
import { instanceLayout } from "../src/instance.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import contextlib, io, json, os, subprocess, sys, time, urllib.error, urllib.request
script, case = sys.argv[1], json.loads(sys.argv[2])
os.environ['HOME'] = case['home']
boot = 0.0 if case['evidence'] == 'unset' else case['boot']
clock = {'now': boot + case['tickAge'], 'slept': 0.0}
requests, mutations, asked = [], [], []
def fsync(descriptor):
    if case['crashOnSync']: raise SystemExit(-9)
os.fsync = fsync
def sleep(seconds):
    global boot
    clock['now'] += seconds
    clock['slept'] += seconds
    if clock['slept'] > case['killedAfter']: raise SystemExit(-15)
    if clock['slept'] == case['restartedAfter']: boot = clock['now']
time.sleep = sleep
time.monotonic = lambda: clock['now']
def systemctl(argv, **kwargs):
    asked.append(argv)
    if case['evidence'] == 'broken': raise subprocess.CalledProcessError(1, argv)
    state = case['evidence'] if case['evidence'] in ('inactive', 'activating') else 'active'
    started = {'unset': 0, 'future': int((clock['now'] + 1) * 1000000)}.get(case['evidence'], int(boot * 1000000))
    text = f"ActiveState={state}\nExecMainStartTimestampMonotonic={started}\nNRestarts={case['restarts']}\n"
    return subprocess.CompletedProcess(argv, 0, text, '')
subprocess.run = systemctl
class Reply:
    def __init__(self, value): self.body = json.dumps(value).encode()
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self, limit): return self.body
grown = {'count': 0}
def counters(age):
    if age < case['readyAge']: return case['early']
    return {'Free': 18 - grown['count'], 'Max': 32}
class Store:
    def open(self, request, **kwargs):
        url, method, age = request.full_url, request.get_method(), clock['now'] - boot
        requests.append(url)
        if method != 'GET': mutations.append([method, age])
        if '/topics/.system/log/' in url:
            if age < case['filerAge'] or case['laterPage'] and 'lastFileName=2020' in url: raise urllib.error.URLError(ConnectionRefusedError(111, 'Connection refused'))
            if method == 'DELETE': return Reply({})
            return Reply({'Path': '/topics/.system/log', 'Entries': [{'FullPath': '/topics/.system/log/2020-01-01', 'Mode': 1 << 31}], 'ShouldDisplayLoadMore': case['laterPage'], 'LastFileName': '2020-01-01'})
        if age < case['masterAge']: raise urllib.error.URLError(ConnectionRefusedError(111, 'Connection refused'))
        if '/vol/grow?' in url:
            count = int(url.split('count=')[1].split('&')[0])
            grown['count'] += count
            return Reply({'count': count})
        slots = counters(age)
        if url.endswith('/vol/status'):
            return Reply({'Version': '4.48', 'Volumes': {**slots, 'DataCenters': {}}})
        return Reply({'Topology': {**slots, 'Layouts': None}})
urllib.request.build_opener = lambda *args: Store()
sys.argv = ['maintenance', case['action'], *case['arguments']]
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        exec(script, {'__name__': '__main__'})
    except SystemExit as result:
        code = result.code
print(json.dumps({'asked': asked, 'code': code, 'err': err.getvalue(), 'mutations': mutations,
    'records': [json.loads(line) for line in out.getvalue().splitlines()], 'slept': clock['slept']}))
`;

const Outcome = Schema.Struct({
  asked: Schema.Array(Schema.Array(Schema.String)),
  code: Schema.Finite,
  err: Schema.String,
  mutations: Schema.Array(Schema.Tuple([Schema.String, Schema.Finite])),
  records: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ error: Schema.optionalKey(Schema.String) }),
      [Schema.Record(Schema.String, Schema.Unknown)]
    )
  ),
  slept: Schema.Finite,
});

const host = {
  dataRoot: "/srv/example/mailbox",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const mischief = {
  dataRoot: "/srv/example/mischief",
  instance: "mischief",
  portBase: 28_010,
};

const unregistered = { Free: 0, Max: 0 };

const run = (input: {
  readonly action: string;
  readonly boot?: number;
  readonly crashOnSync?: boolean;
  readonly early?: unknown;
  readonly evidence?: string;
  readonly filerAge?: number;
  readonly home?: string;
  readonly killedAfter?: number;
  readonly laterPage?: boolean;
  readonly masterAge?: number;
  readonly named: boolean;
  readonly readyAge: number;
  readonly restartedAfter?: number;
  readonly restarts?: number;
  readonly tickAge: number;
}) =>
  Effect.gen(function* maintenance() {
    const shell = yield* localExec;
    const fs = yield* FileSystem.FileSystem;
    const home = input.home ?? (yield* fs.makeTempDirectoryScoped());
    const layout = instanceLayout(host, input.named ? mischief : {});

    const script = input.named
      ? renderMaintenanceScript(host, mischief)
      : renderMaintenanceScript(host);

    const result = yield* shell.exec([
      "python3",
      "-c",
      fixture,
      script.text,
      JSON.stringify({
        boot: 5000,
        crashOnSync: false,
        early: unregistered,
        evidence: "ok",
        filerAge: 0,
        killedAfter: 9999,
        laterPage: false,
        masterAge: 0,
        restartedAfter: -1,
        restarts: 0,
        ...input,
        arguments: input.named
          ? [
              "--instance",
              layout.instance,
              "--master",
              `http://127.0.0.1:${layout.ports.master}`,
              "--filer",
              `http://127.0.0.1:${layout.ports.filer}`,
              "--root",
              "/topics/.system/log",
            ]
          : [],
        home,
      }),
    ]);

    expect(result.code, result.stdout).toBe(0);

    const outcome = yield* Schema.decodeEffect(Schema.fromJsonString(Outcome))(
      result.stdout
    );

    for (const argv of outcome.asked) {
      expect(argv.at(-1)).toBe(layout.storeUnit);
    }

    return outcome;
  }).pipe(Effect.scoped);

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ maximum, minimum })));

const expectAlarm = (outcome: typeof Outcome.Type, error: string) => {
  expect(outcome.code).toBe(1);

  const last = outcome.records.at(-1);

  expect(last).toMatchObject({ alarm: true, diagnosticUnavailable: true });
  expect(last?.error).toContain(error);
};

const action = Arbitrary.schema(Schema.Literals(["grow", "retain"]));

const named = Arbitrary.schema(Schema.Boolean);

it.effect.prop(
  "a tick on a store that just started waits for its counters, then does its work once",
  {
    action,
    filerLag: between(-20, 4),
    masterAge: between(0, 3),
    named,
    ready: between(4, 24),
    restarts: between(0, 2),
    tickAge: between(0, 3),
  },
  ({ filerLag, ready, ...input }) =>
    Effect.gen(function* freshThenReady() {
      const filerAge = Math.max(0, ready + filerLag);

      const outcome = yield* run({ ...input, filerAge, readyAge: ready });

      expect(outcome.code, outcome.err).toBe(0);
      expect(outcome.slept).toBeGreaterThan(0);
      expect(outcome.slept).toBeLessThanOrEqual(32);

      if (input.action === "grow") {
        expect(outcome.mutations.map(([method]) => method)).toEqual(["POST"]);
        expect(outcome.mutations[0]?.[1]).toBeGreaterThan(ready);
        expect(outcome.records).toMatchObject([
          { after: { freeVolumeSlots: 10 }, before: { freeVolumeSlots: 18 } },
        ]);
      } else {
        expect(outcome.mutations.map(([method]) => method)).toEqual(["DELETE"]);
        expect(outcome.records).toMatchObject([
          { deletedLogDays: 1 },
          { alarm: false, freeVolumeSlots: 18 },
        ]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);

it.effect.prop(
  "a store that just started and never gets ready ends quietly within the bound, unless systemd had to restart it",
  {
    action,
    named,
    refused: Arbitrary.schema(Schema.Boolean),
    restarts: between(0, 2),
    tickAge: between(0, 59),
  },
  ({ refused, ...input }) =>
    Effect.gen(function* freshNeverReady() {
      const outcome = yield* run({
        ...input,
        filerAge: 9999,
        masterAge: refused ? 9999 : 0,
        readyAge: 9999,
      });

      expect(outcome.mutations).toEqual([]);
      expect(outcome.slept).toBeGreaterThanOrEqual(30);
      expect(outcome.slept).toBeLessThanOrEqual(31);

      if (input.restarts > 0) {
        expectAlarm(
          outcome,
          refused ? "refused" : "invalid storage slot counters"
        );
      } else {
        expect(outcome.code).toBe(0);
        expect(outcome.records).toEqual([]);
        expect(outcome.err).toMatch(
          /^store just started \(\d+s ago\) and is not ready after waiting 30s; will try at the next tick\n$/u
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);

it.effect.prop(
  "missing counters fail at once when the store started long ago or its start time cannot be proven",
  {
    action,
    fresh: between(0, 59),
    named,
    old: between(61, 100_000),
    refused: Arbitrary.schema(Schema.Boolean),
  },
  ({ fresh, old, refused, ...input }) =>
    Effect.gen(function* longRunning() {
      for (const { evidence, tickAge } of [
        { evidence: "ok", tickAge: 60 },
        { evidence: "ok", tickAge: old },
        { evidence: "broken", tickAge: fresh },
        { evidence: "inactive", tickAge: fresh },
        { evidence: "activating", tickAge: fresh },
        { evidence: "future", tickAge: fresh },
        { evidence: "unset", tickAge: fresh },
      ]) {
        const outcome = yield* run({
          ...input,
          evidence,
          filerAge: refused ? 999_999 : 0,
          masterAge: refused ? 999_999 : 0,
          readyAge: 999_999,
          tickAge,
        });

        expectAlarm(
          outcome,
          refused ? "refused" : "invalid storage slot counters"
        );
        expect(outcome.slept).toBe(0);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "counters that are wrong in any other way fail at once even on a fresh store, and diagnose never waits",
  {
    named,
    tickAge: between(0, 59),
  },
  (input) =>
    Effect.gen(function* malformed() {
      const wrong = [
        { Free: -1, Max: 32 },
        { Free: 33, Max: 32 },
        { Free: 1, Max: 0 },
        { Free: "0", Max: "0" },
        { Free: false, Max: false },
        { Free: null, Max: null },
      ];

      for (const { action: mode, early } of [
        ...wrong.map((pair) => ({ action: "grow", early: pair })),
        ...wrong.map((pair) => ({ action: "retain", early: pair })),
        { action: "diagnose", early: unregistered },
      ]) {
        const outcome = yield* run({
          ...input,
          action: mode,
          early,
          readyAge: 9999,
        });

        expectAlarm(outcome, "invalid storage slot counters");
        expect(outcome.slept).toBe(0);
        expect(outcome.asked).toEqual([]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "retain fails when the master is ready but the filer still refuses after the wait, while grow carries on",
  { named, tickAge: between(0, 59) },
  (input) =>
    Effect.gen(function* filerOnly() {
      const never = { ...input, filerAge: 9999, readyAge: 0 };
      const retained = yield* run({ ...never, action: "retain" });

      expectAlarm(retained, "refused");
      expect(retained.mutations).toEqual([]);
      expect(retained.slept).toBeGreaterThanOrEqual(30);
      expect(retained.slept).toBeLessThanOrEqual(32);

      const grown = yield* run({ ...never, action: "grow" });

      expect(grown.code).toBe(0);
      expect(grown.slept).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "a later log page that refuses the connection fails at once on a fresh store and deletes nothing",
  { named, tickAge: between(0, 59) },
  (input) =>
    Effect.gen(function* laterPage() {
      const outcome = yield* run({
        ...input,
        action: "retain",
        laterPage: true,
        readyAge: 0,
      });

      expectAlarm(outcome, "refused");
      expect(outcome.mutations).toEqual([]);
      expect(outcome.slept).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "a record that cannot be written fails at once, and a damaged one counts as an earlier unready start",
  {
    action,
    damaged: Arbitrary.schema(Schema.Literals(["", "{", "{}", "7"])),
    named,
  },
  ({ damaged, ...input }) =>
    Effect.gen(function* badRecord() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const layout = instanceLayout(host, input.named ? mischief : {});
      const state = `${home}/.local/state/storage-maintenance`;
      const never = { ...input, home, readyAge: 9999, tickAge: 2 };

      yield* fs.writeFileString(`${home}/.local`, "");

      const unwritable = yield* run(never);

      expectAlarm(unwritable, ".local");
      expect(unwritable.slept).toBe(0);

      yield* fs.remove(`${home}/.local`);
      yield* fs.makeDirectory(state, { recursive: true });
      yield* fs.writeFileString(
        `${state}/${layout.storeUnit}.${input.action}.json`,
        damaged
      );

      expectAlarm(yield* run(never), "last 2 starts");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a crash while the record is written keeps the earlier record, and its folder is private",
  { action, named },
  (input) =>
    Effect.gen(function* interruptedRecord() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const layout = instanceLayout(host, input.named ? mischief : {});
      const state = `${home}/.local/state/storage-maintenance`;
      const record = `${state}/${layout.storeUnit}.${input.action}.json`;
      const never = { ...input, home, readyAge: 9999, tickAge: 2 };

      expect((yield* run(never)).code).toBe(0);

      const earlier = yield* fs.readFileString(record);
      const folder = yield* fs.stat(state);

      expect(earlier).toBe("[5000000000]");
      expect(folder.mode % 0o1000).toBe(0o700);

      const crashed = yield* run({ ...never, boot: 5100, crashOnSync: true });

      expect(crashed.code).toBe(-9);
      expect(yield* fs.readFileString(record)).toBe(earlier);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "a record that cannot be deleted only warns, and the job still does its work",
  { action, named },
  (input) =>
    Effect.gen(function* stuckRecord() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const layout = instanceLayout(host, input.named ? mischief : {});

      yield* fs.makeDirectory(
        `${home}/.local/state/storage-maintenance/${layout.storeUnit}.${input.action}.json`,
        { recursive: true }
      );

      const outcome = yield* run({ ...input, home, readyAge: 0, tickAge: 90 });

      expect(outcome.code).toBe(0);
      expect(outcome.err).toContain("cannot clear the unready store record");
      expect(outcome.mutations).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "a store restarted during the wait counts as a second unready start",
  { action, named, restartedAfter: between(1, 28) },
  (input) =>
    Effect.gen(function* restartedMidWait() {
      const outcome = yield* run({ ...input, readyAge: 9999, tickAge: 2 });

      expectAlarm(outcome, "last 2 starts");
      expect(outcome.slept).toBeGreaterThanOrEqual(30);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const Tick = Schema.Struct({
  action: Schema.Literals(["grow", "retain"]),
  fate: Schema.Literals(["never", "never", "killed", "late", "ready"]),
  restarted: Schema.Boolean,
});

interface Model {
  boot: number;
  readonly unready: { grow: number[]; retain: number[] };
}

interface Real {
  readonly home: string;
  readonly named: boolean;
}

const tickCommand = (tick: typeof Tick.Type): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.storageRestarts.tick")(
    function* runTick(model: Model, real: Real) {
      model.boot += tick.restarted ? 100 : 0;

      const outcome = yield* run({
        ...real,
        action: tick.action,
        boot: model.boot,
        filerAge: { killed: 9999, late: 12, never: 9999, ready: 0 }[tick.fate],
        killedAfter: tick.fate === "killed" ? 5 : 9999,
        readyAge: { killed: 9999, late: 12, never: 9999, ready: 0 }[tick.fate],
        tickAge: 2,
      });

      if (tick.fate === "ready") {
        model.unready[tick.action] = [];
        expect(outcome.code).toBe(0);
        expect(outcome.slept).toBe(0);

        return;
      }

      const starts = [
        ...model.unready[tick.action].filter((start) => start !== model.boot),
        model.boot,
      ];

      model.unready[tick.action] = starts;

      if (starts.length >= 3) {
        expectAlarm(outcome, "last 3 starts");
        expect(outcome.slept).toBe(0);
      } else if (tick.fate === "killed") {
        expect(outcome.code).toBe(-15);
      } else if (tick.fate === "late") {
        model.unready[tick.action] = [];
        expect(outcome.code).toBe(0);
        expect(outcome.slept).toBeGreaterThan(0);
      } else if (starts.length === 2) {
        expectAlarm(outcome, "last 2 starts");
        expect(outcome.slept).toBeGreaterThanOrEqual(30);
      } else {
        expect(outcome.code).toBe(0);
        expect(outcome.err).toContain("will try at the next tick");
      }
    },
    Effect.provide(NodeServices.layer),
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () =>
    `Tick(${tick.action}, ${tick.fate}, restarted=${tick.restarted})`,
});

it.effect.prop(
  "clean restarts that never get ready alarm from the second start on, separately for each job, until a tick meets a ready store",
  {
    named,
    ticks: Arbitrary.schema(
      Schema.Array(Tick).check(Schema.isMinLength(4), Schema.isMaxLength(12))
    ),
  },
  ({ named: isNamed, ticks }) =>
    Effect.gen(function* restartLoop() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: { boot: 5000, unready: { grow: [], retain: [] } },
            real: { home, named: isNamed },
          }),
          ticks.map(tickCommand)
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);
