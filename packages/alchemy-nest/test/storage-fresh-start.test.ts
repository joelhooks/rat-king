import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { renderMaintenanceScript } from "../src/index.ts";
import { instanceLayout } from "../src/instance.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import contextlib, io, json, subprocess, sys, time, urllib.error, urllib.request
script, case = sys.argv[1], json.loads(sys.argv[2])
boot = 0.0 if case['evidence'] == 'unset' else 5000.0
clock = {'now': boot + case['tickAge'], 'slept': 0.0}
requests, mutations, asked = [], [], []
def sleep(seconds):
    clock['now'] += seconds
    clock['slept'] += seconds
time.sleep = sleep
time.monotonic = lambda: clock['now']
def systemctl(argv, **kwargs):
    asked.append(argv)
    if case['evidence'] == 'broken': raise subprocess.CalledProcessError(1, argv)
    state = 'inactive' if case['evidence'] == 'inactive' else 'active'
    started = 0 if case['evidence'] == 'unset' else int(boot * 1000000)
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
            if age < case['filerAge']: raise urllib.error.URLError(ConnectionRefusedError(111, 'Connection refused'))
            if method == 'DELETE': return Reply({})
            return Reply({'Path': '/topics/.system/log', 'Entries': [{'FullPath': '/topics/.system/log/2020-01-01', 'Mode': 1 << 31}], 'ShouldDisplayLoadMore': False})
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
  readonly early?: unknown;
  readonly evidence?: string;
  readonly filerAge?: number;
  readonly masterAge?: number;
  readonly named: boolean;
  readonly readyAge: number;
  readonly restarts?: number;
  readonly tickAge: number;
}) =>
  Effect.gen(function* maintenance() {
    const shell = yield* localExec;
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
        early: unregistered,
        evidence: "ok",
        filerAge: 0,
        masterAge: 0,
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
  });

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
    evidence: Arbitrary.schema(
      Schema.Literals(["ok", "broken", "inactive", "unset"])
    ),
    named,
    refused: Arbitrary.schema(Schema.Boolean),
    tickAge: between(0, 100_000),
  },
  ({ refused, tickAge, ...input }) =>
    Effect.gen(function* longRunning() {
      const ages = input.evidence === "ok" ? [60, tickAge + 60] : [tickAge];

      for (const age of ages) {
        const outcome = yield* run({
          ...input,
          filerAge: refused ? 999_999 : 0,
          masterAge: refused ? 999_999 : 0,
          readyAge: 999_999,
          tickAge: age,
        });

        expectAlarm(
          outcome,
          refused ? "refused" : "invalid storage slot counters"
        );
        expect(outcome.slept).toBe(0);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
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
