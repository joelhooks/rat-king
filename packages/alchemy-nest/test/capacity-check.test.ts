import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Match, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import {
  capacityCheckScript,
  capacityCheckTimer,
  capacityCheckUnit,
} from "../src/capacity-check.ts";
import { instanceLayout } from "../src/instance.ts";
import { localExec } from "../src/local-exec.ts";
import type { UnitProps } from "../src/systemd.ts";

const fixture = String.raw`
import contextlib, http.client, io, json, os, subprocess, sys, time
script, case = sys.argv[1], json.loads(sys.argv[2])
os.environ['HOME'] = case['home']
clock = {'mono': 1000000.0, 'wall': case['now']}
def sleep(seconds):
    clock['mono'] += seconds
    clock['wall'] += seconds
time.sleep = sleep
time.monotonic = lambda: clock['mono']
time.time = lambda: clock['wall']
def systemctl(argv, **kwargs):
    if case['systemctl'] != 0: raise subprocess.CalledProcessError(1, argv)
    unit = case['units'][argv[-1]]
    return subprocess.CompletedProcess(argv, 0, f"ActiveState={unit['state']}\nExecMainStartTimestampMonotonic={int((1000000.0 - unit['age']) * 1000000)}\n", '')
subprocess.run = systemctl
asked = []
def sample(age): return {'started_ms': int((case['now'] - age) * 1000), 'leases': [{'node': 'private-name'}]}
def ready(age): return json.dumps({'ready': sample(age)}).encode()
def refreshing(previous): return json.dumps({'refreshing': {'expires_ms': 1, **previous}}).encode()
bodies = {
    'fresh': ready(case['age']),
    'refreshing': refreshing({'previous': sample(case['age'])}),
    'stale': ready(300 + 1 + case['age']),
    'stale-refreshing': refreshing({'previous': sample(300 + 1 + case['age'])}),
    'cut': ready(1)[:-9],
    'deep': b'[' * 200000,
    'empty': b'',
    'junk': b'private-name \xff',
    'list': b'[]',
    'no-previous': refreshing({}),
    'null-previous': refreshing({'previous': None}),
    'future': ready(-60),
    'text-date': b'{"ready": {"started_ms": "private-name", "leases": []}}',
    'true-date': b'{"ready": {"started_ms": true, "leases": []}}',
    'two-kinds': json.dumps({'ready': sample(1), 'refreshing': {'expires_ms': 1, 'previous': sample(1)}}).encode(),
    'moved': ready(1),
    'missing': ready(1),
    'error': ready(1),
    'huge': ready(1) + b' ' * (5 * 1024 * 1024),
    'slow': ready(1) + b' ' * 100,
}
statuses = {'missing': 404, 'error': 500, 'moved': 302}
breaks = {'silent': TimeoutError('timed out'), 'refused': ConnectionRefusedError(111, 'refused'), 'gibberish': http.client.BadStatusLine('private-name')}
class Reply:
    def __init__(self, kind):
        self.kind, self.status = kind, statuses.get(kind, 200)
        self.left = bodies.get(kind, b'private-name')
    def read1(self, limit):
        if self.kind == 'reset': raise ConnectionResetError('reset')
        if self.kind == 'slow':
            sleep(4)
            limit = 1
        piece, self.left = self.left[:limit], self.left[limit:]
        return piece
class Connection:
    def __init__(self, host, port, timeout):
        assert (host, port) == ('127.0.0.1', case['filerPort']) and timeout <= 10, (host, port, timeout)
    def request(self, method, path):
        self.kind = case['first'] if case['first'] and not asked else case['kind']
        asked.append(f'{method} {path}')
        if self.kind in breaks:
            sleep(10 if self.kind == 'silent' else 0)
            raise breaks[self.kind]
    def getresponse(self): return Reply(self.kind)
    def close(self): pass
http.client.HTTPConnection = Connection
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        exec(script, {'__name__': '__main__'})
    except SystemExit as result:
        code = result.code
print(json.dumps({'asked': asked, 'code': code, 'journal': err.getvalue(), 'now': clock['wall'], 'record': json.loads(out.getvalue()), 'took': clock['wall'] - case['now']}))
`;

const Outcome = Schema.Struct({
  asked: Schema.Array(Schema.String),
  code: Schema.Finite,
  journal: Schema.String,
  now: Schema.Finite,
  record: Schema.StructWithRest(Schema.Struct({ looked: Schema.Boolean }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
  took: Schema.Finite,
});

const Good = Schema.Literals(["fresh", "refreshing"]);

const Stale = Schema.Literals(["stale", "stale-refreshing"]);

const Unusable = Schema.Literals([
  "cut",
  "deep",
  "empty",
  "error",
  "future",
  "gibberish",
  "huge",
  "junk",
  "list",
  "missing",
  "moved",
  "no-previous",
  "null-previous",
  "refused",
  "reset",
  "silent",
  "slow",
  "text-date",
  "true-date",
  "two-kinds",
]);

const FileContent = Schema.Union([Good, Stale, Unusable]);

type Content = typeof FileContent.Type;

const isGood = Schema.is(Good);

const isStale = Schema.is(Stale);

const host = {
  dataRoot: "/srv/example/cells",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const layout = instanceLayout(host, {});

const settled = { age: 90_000, state: "active" };

const run = (input: {
  readonly age?: number;
  readonly first?: Content | "";
  readonly home: string;
  readonly kind: Content;
  readonly node?: { readonly age: number; readonly state: string };
  readonly now?: number;
  readonly store?: { readonly age: number; readonly state: string };
  readonly systemctl?: number;
}) =>
  Effect.gen(function* look() {
    const shell = yield* localExec;

    const result = yield* shell.exec([
      "python3",
      "-c",
      fixture,
      capacityCheckScript(layout, "hosted-cells"),
      JSON.stringify({
        age: input.age ?? 5,
        filerPort: layout.ports.filer,
        first: input.first ?? "",
        home: input.home,
        kind: input.kind,
        now: input.now ?? 1_800_000_000,
        systemctl: input.systemctl ?? 0,
        units: {
          [layout.nodeUnit]: input.node ?? settled,
          [layout.storeUnit]: input.store ?? settled,
        },
      }),
    ]);

    expect(result.code, result.stdout).toBe(0);

    const outcome = yield* Schema.decodeEffect(Schema.fromJsonString(Outcome))(
      result.stdout
    );

    expect(outcome.journal).not.toContain("private-name");
    expect(outcome.took).toBeLessThan(50);
    expect(new Set(outcome.asked).size).toBeLessThan(2);
    expect(outcome.asked.length).toBeLessThan(3);

    for (const asked of outcome.asked) {
      expect(asked).toBe("GET /buckets/hosted-cells/fleet/capacity-v1.json");
    }

    return outcome;
  });

const Step = Schema.Union([
  Schema.TaggedStruct("Look", {
    first: Schema.Union([Schema.Literal(""), Unusable]),
    wait: Schema.Literals([120, 300, 300, 360, 540]),
  }),
  Schema.TaggedStruct("Wait", {
    seconds: Schema.Literals([120, 660, 18_300]),
  }),
  Schema.TaggedStruct("FileBecomes", { content: FileContent }),
  Schema.TaggedStruct("Restart", {
    unit: Schema.Literals(["node", "store"]),
  }),
  Schema.TaggedStruct("SpoilRecord", {
    text: Schema.Literals([
      "",
      "not json",
      "[]",
      '{"at":9e12,"good":false}',
      '{"at":"now","good":false}',
      '{"good":false}',
    ]),
  }),
]);

interface Model {
  content: Content;
  lastBad: number | undefined;
  now: number;
  readonly started: { node: number; store: number };
}

interface Real {
  readonly home: string;
}

const fileOf = (home: string) =>
  `${home}/.local/state/storage-maintenance/${layout.nodeUnit}.capacity-check.json`;

const lookOnce = Effect.fn("Test.capacityCheck.look")(function* lookOnce(
  model: Model,
  real: Real,
  first: Content | ""
) {
  const age = {
    node: model.now - model.started.node,
    store: model.now - model.started.store,
  };

  const outcome = yield* run({
    first,
    home: real.home,
    kind: model.content,
    node: { age: age.node, state: "active" },
    now: model.now,
    store: { age: age.store, state: "active" },
  });

  const looked = age.node >= 600 && age.store >= 600;
  const good = isGood(model.content);

  const inARow =
    model.lastBad !== undefined && outcome.now - model.lastBad <= 480;

  const fails = looked && !good && (isStale(model.content) || inARow);

  expect(outcome.record.looked).toBe(looked);
  expect(outcome.code).toBe(fails ? 1 : 0);
  expect(outcome.asked.length > 0).toBe(looked);
  expect(outcome.journal.startsWith("CAPACITY FILE FAULT")).toBe(fails);
  expect(outcome.journal.startsWith("NOTED")).toBe(looked && !good && !fails);
  expect(outcome.journal.includes("paging and balancing are off")).toBe(
    looked && !good
  );
  expect(outcome.journal.includes("not a mail outage")).toBe(looked && !good);
  model.now = outcome.now;

  if (looked) {
    model.lastBad = good ? undefined : outcome.now;
  }
});

const spoil = Effect.fn("Test.capacityCheck.spoil")(function* spoil(
  model: Model,
  real: Real,
  text: string
) {
  const fs = yield* FileSystem.FileSystem;
  const file = fileOf(real.home);
  yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), {
    recursive: true,
  });
  yield* fs.writeFileString(file, text);
  model.lastBad = undefined;
});

const stepCommand = (step: typeof Step.Type): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.capacityCheck.step")(
    function* runStep(model: Model, real: Real) {
      yield* Match.value(step).pipe(
        Match.tagsExhaustive({
          FileBecomes: ({ content }) =>
            Effect.sync(() => {
              model.content = content;
            }),
          Look: ({ first, wait }) =>
            lookOnce(model, real, first).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  model.now += wait;
                })
              )
            ),
          Restart: ({ unit }) =>
            Effect.sync(() => {
              model.started[unit] = model.now;
            }),
          SpoilRecord: ({ text }) => spoil(model, real, text),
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
  "a look fails on a stale sample at once and on anything unusable the second time in a row, one bad read is retried, a good look clears it, and nothing is read for ten minutes after celld or the store starts",
  {
    bad: Arbitrary.schema(Unusable),
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(4), Schema.isMaxLength(14))
    ),
    unit: Arbitrary.schema(Schema.Literals(["node", "store"])),
  },
  ({ bad, steps, unit }) =>
    Effect.gen(function* looks() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();

      const look = {
        _tag: "Look" as const,
        first: "" as const,
        wait: 300 as const,
      };

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: {
              content: "fresh" as const,
              lastBad: undefined,
              now: 1_800_000_000,
              started: { node: 1_799_000_000, store: 1_799_000_000 },
            },
            real: { home },
          }),
          [
            ...steps,
            { _tag: "Wait" as const, seconds: 660 as const },
            { _tag: "FileBecomes" as const, content: bad },
            look,
            look,
            { _tag: "Restart" as const, unit },
            look,
            look,
            look,
          ].map(stepCommand)
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 } }
);

it.effect(
  "every kind of unusable file is noted once, fails the second time and starts over after a good look, and every usable one passes up to five minutes old",
  () =>
    Effect.gen(function* everyKind() {
      const fs = yield* FileSystem.FileSystem;

      for (const kind of Unusable.literals) {
        const home = yield* fs.makeTempDirectoryScoped();
        const codes: number[] = [];

        for (const [index, content] of [
          "fresh" as const,
          kind,
          kind,
          "fresh" as const,
          kind,
        ].entries()) {
          const { code } = yield* run({
            home,
            kind: content,
            now: 1_800_000_000 + index * 300,
          });

          codes.push(code);
        }

        expect(codes, kind).toEqual([0, 0, 1, 0, 0]);
      }

      for (const kind of [...Good.literals, ...Stale.literals]) {
        for (const age of [0, 299]) {
          const home = yield* fs.makeTempDirectoryScoped();
          const { code } = yield* run({ age, home, kind });
          expect(code, `${kind} ${age}`).toBe(isGood(kind) ? 0 : 1);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a look that cannot record itself, or cannot tell when celld started, fails",
  () =>
    Effect.gen(function* blind() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      expect((yield* run({ home: "/dev/null", kind: "fresh" })).code).toBe(1);

      const unknown = yield* run({ home, kind: "fresh", systemctl: 1 });
      expect(unknown.code).toBe(1);
      expect(unknown.record.looked).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const lines = (unit: UnitProps, wanted: string) =>
  unit.sections
    .flatMap((section) => section.lines)
    .flatMap(([key, value]) => (key === wanted ? [value] : []));

const ticksOfDay = () => {
  const parsed =
    /^\*-\*-\* (?<hours>[\d,.]+):(?<first>\d{2})\/(?<every>\d+):00 America\/Los_Angeles$/u.exec(
      lines(capacityCheckTimer(host.home, [], layout), "OnCalendar").join("\n")
    )?.groups;

  const every = Number(parsed?.every);

  return (parsed?.hours ?? "").split(",").flatMap((part) => {
    const [from = 0, to = from] = part.split("..").map(Number);

    return Array.from({ length: to - from + 1 }, (_, hour) => from + hour)
      .flatMap((hour) =>
        Array.from(
          { length: Math.ceil((60 - Number(parsed?.first)) / every) },
          (_, index) => hour * 60 + Number(parsed?.first) + index * every
        )
      )
      .toSorted((left, right) => left - right);
  });
};

const minutesInDay = 1440;

it.effect.prop(
  "a fault that begins at any minute fails at the second look after it, and a bad look from before the quiet hours never counts as the first of the two after them",
  {
    began: Arbitrary.schema(
      Schema.Union([
        Schema.Int.check(Schema.isBetween({ maximum: 1439, minimum: 0 })),
        Schema.Int.check(Schema.isBetween({ maximum: 65, minimum: 45 })),
        Schema.Int.check(Schema.isBetween({ maximum: 370, minimum: 350 })),
      ])
    ),
    kind: Arbitrary.schema(Unusable),
    late: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 59, minimum: 0 }))
    ),
  },
  ({ began, kind, late }) =>
    Effect.gen(function* overnight() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const day = ticksOfDay();

      const looks = [...day, ...day.map((at) => at + minutesInDay)].filter(
        (at) => at >= began
      );

      const midnight = 1_800_000_000;
      const failed: number[] = [];

      for (const [index, at] of looks.slice(0, 3).entries()) {
        const { code } = yield* run({
          home,
          kind,
          now: midnight + at * 60 + (index % 2 === 0 ? 0 : late),
        });

        if (code === 1) {
          failed.push(at);
        }
      }

      const quietEnds = 6 * 60;
      const lastBeforeQuiet = began > 53 && began <= 58;
      const firstLook = lastBeforeQuiet ? quietEnds + 3 : (looks[0] ?? 0);
      expect(failed[0]).toBe(firstLook + 5);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 60 } }
);

it("looks come every five minutes from 6:03 AM to 12:58 AM Pacific, none between 1:00 and 6:00 AM, and clear of the store's other jobs", () => {
  const ticks = ticksOfDay().toSorted((left, right) => left - right);

  expect(ticks).toEqual(
    Array.from(
      { length: minutesInDay / 5 },
      (_, index) => index * 5 + 3
    ).filter((at) => at < 60 || at >= 6 * 60)
  );
});

it("a look only runs while celld and the store are both up, within its limits, is not marked failed when it is told to stop, and never catches up on a missed look", () => {
  const service = capacityCheckUnit(host.home, "/example.py", [], layout);

  expect(service).toMatchObject({ enabled: false, started: false });
  expect(lines(service, "Requisite").join(" ").split(" ").toSorted()).toEqual(
    [layout.nodeUnit, layout.storeUnit].toSorted()
  );
  expect(lines(service, "After")).toEqual(lines(service, "Requisite"));
  expect(lines(service, "Type")).toEqual(["oneshot"]);
  expect(lines(service, "TimeoutStartSec")).toEqual(["1min"]);
  expect(lines(service, "MemoryMax")).toEqual(["128M"]);
  expect(lines(service, "CPUQuota")).toEqual(["10%"]);
  expect(lines(service, "Restart")).toEqual(["no"]);
  expect(lines(service, "SuccessExitStatus")).toEqual(["SIGTERM"]);
  expect(
    lines(capacityCheckTimer(host.home, [], layout), "Persistent")
  ).toEqual(["false"]);
});
