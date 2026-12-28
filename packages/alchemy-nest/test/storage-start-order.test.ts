import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { localExec } from "../src/local-exec.ts";
import { storageMaintenanceScript } from "../src/storage-maintenance-script.ts";

const fixture = String.raw`
import contextlib, io, json, os, re, subprocess, sys, types, urllib.request
script, case = sys.argv[1], json.loads(sys.argv[2])
texts = {'volumes': 'volume.go:626 Start Seaweed volume server 30GB 4.48 at 127.0.0.1:18081',
         'filer': 'filer.go:448 Start Seaweed Filer 30GB 4.48 at 127.0.0.1:18888',
         'master': 'master.go:270 Start Seaweed Master 30GB 4.48 at 127.0.0.1:19333'}
invocations = {'current': 'a' * 32, 'earlier': 'b' * 32}
def systemctl(options):
    assert options['--timestamp'] == 'unix' and options['--'] == 'rat-king-seaweedfs.service'
    values = {'ActiveState': case['state'], 'ExecMainStartTimestamp': '@' + str(case['started']), 'InvocationID': invocations['current']}
    return ''.join(f'{name}={values[name]}\n' for name in options['--property'].split(','))
def journalctl(options):
    since, until = (int(options[name].removeprefix('@')) - case['started'] for name in ('--since', '--until'))
    return ''.join(texts[line['part']] + '\n' for line in case['lines']
        if invocations[line['start']] == options['_SYSTEMD_INVOCATION_ID'] and since <= line['at'] <= until and re.search(options['--grep'], texts[line['part']]))
def run(argv, **kwargs):
    name = argv[0].rsplit('/', 1)[1]
    assert '--user' in argv and kwargs['timeout'] == 3
    trouble = case['trouble'] if case['broken'] == name else 'none'
    if trouble == 'missing': raise FileNotFoundError(argv[0])
    if trouble == 'slow': raise subprocess.TimeoutExpired(argv, kwargs['timeout'])
    if trouble == 'fails': raise subprocess.CalledProcessError(1, argv)
    if trouble == 'undecodable': raise UnicodeDecodeError('utf-8', b'\xff', 0, 1, 'invalid start byte')
    options = {'--': argv[-1], **dict(part.split('=', 1) for part in argv if '=' in part)}
    text = {'systemctl': systemctl, 'journalctl': journalctl}[name](options)
    if name == 'journalctl' and text == '': raise subprocess.CalledProcessError(1, argv)
    return subprocess.CompletedProcess(argv, 0, {'empty': '', 'garbage': 'x=y\nnothing'}.get(trouble, text), '')
subprocess.run = run
def lstat(path):
    part = {'/tmp/seaweedfs-volume-grpc-28081.sock': 'volumes', '/tmp/seaweedfs-filer-18888.sock': 'filer'}[path]
    if case['sockets'][part] is None: raise FileNotFoundError(path)
    return types.SimpleNamespace(st_mtime_ns=case['started'] * 1000000000 + case['sockets'][part] * 1000000)
os.lstat = lstat
class Reply:
    def __init__(self, value): self.body = json.dumps(value).encode()
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self, limit): return self.body
class Store:
    def open(self, request, **kwargs):
        slots = {'Free': case['free'], 'Max': 4096}
        if request.full_url.endswith('/vol/status'): return Reply({'Version': '4.48', 'Volumes': {**slots, 'DataCenters': {}}})
        return Reply({'Topology': {**slots, 'Layouts': None}})
urllib.request.build_opener = lambda *args: Store()
sys.argv = ['maintenance', 'diagnose']
out = io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
    try:
        exec(script, {'__name__': '__main__'})
    except SystemExit as result:
        code = result.code
print(json.dumps({'code': code, 'signal': json.loads(out.getvalue())}))
`;

const Line = Schema.Struct({
  at: Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 })),
  part: Schema.Literals(["volumes", "filer", "master"]),
  start: Schema.Literals(["current", "current", "earlier"]),
});

const Volumes = Schema.Struct({
  ...Line.fields,
  part: Schema.Literal("volumes"),
  start: Schema.Literal("current"),
});

const Filer = Schema.Struct({
  ...Volumes.fields,
  part: Schema.Literal("filer"),
});

const Made = Schema.NullOr(
  Schema.Union([
    Schema.Int.check(Schema.isBetween({ maximum: 320_000, minimum: -20_000 })),
    Schema.Literals([-1, 0, 9000, 300_000, 300_001]),
  ])
);

const Case = Schema.Struct({
  free: Schema.Literals([64, 65]),
  lines: Schema.Union([
    Schema.Array(Line).check(Schema.isMaxLength(6)),
    Schema.Tuple([Volumes, Filer]),
  ]),
  sockets: Schema.Union([
    Schema.Struct({ filer: Made, volumes: Made }),
    Schema.Struct({
      filer: Schema.Literal(9000),
      volumes: Schema.Literal(9000),
    }),
  ]),
  started: Schema.Int.check(
    Schema.isBetween({ maximum: 1_900_000_000, minimum: 1_700_000_000 })
  ),
});

const Trouble = Schema.Struct({
  broken: Schema.Literals(["systemctl", "journalctl"]),
  trouble: Schema.Literals([
    "missing",
    "slow",
    "fails",
    "undecodable",
    "empty",
    "garbage",
  ]),
});

const Answer = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.Finite,
    signal: Schema.Struct({
      alarm: Schema.Boolean,
      freeVolumeSlots: Schema.Finite,
      startOrder: Schema.String,
      storeStartedAt: Schema.NullOr(Schema.String),
    }),
  })
);

const diagnose = (
  input: typeof Case.Type & {
    readonly broken: string;
    readonly state: string;
    readonly trouble: string;
  }
) =>
  Effect.gen(function* answer() {
    const shell = yield* localExec;

    const result = yield* shell.exec([
      "python3",
      "-c",
      fixture,
      storageMaintenanceScript,
      JSON.stringify({
        ...input,
        lines: input.lines.toSorted((left, right) => left.at - right.at),
      }),
    ]);

    expect(result.code).toBe(0);

    return yield* Schema.decodeEffect(Answer)(result.stdout);
  });

const orders = new Map([
  ["volumes then filer", "right"],
  ["filer then volumes", "wrong"],
]);

const fromSockets = ({ filer, volumes }: typeof Case.Type.sockets) => {
  if (filer === null || volumes === null || filer === volumes) {
    return "unknown";
  }

  if (Math.min(filer, volumes) < 0 || Math.max(filer, volumes) > 300_000) {
    return "unknown";
  }

  return volumes < filer ? "right" : "wrong";
};

const expected = ({ lines, sockets }: typeof Case.Type) => {
  const parts = lines
    .toSorted((left, right) => left.at - right.at)
    .filter(
      ({ at, part, start }) =>
        start === "current" && part !== "master" && at <= 300
    )
    .map(({ part }) => part);

  return parts.length < 2
    ? fromSockets(sockets)
    : (orders.get(parts.join(" then ")) ?? "unknown");
};

it.effect.prop(
  "the start order comes from the running store's own first five minutes, from its socket files when log lines are missing, and never touches the alarm",
  { input: Arbitrary.schema(Case) },
  ({ input }) =>
    Effect.gen(function* order() {
      const { code, signal } = yield* diagnose({
        ...input,
        broken: "none",
        state: "active",
        trouble: "none",
      });

      expect(signal.startOrder).toBe(expected(input));
      expect(Date.parse(signal.storeStartedAt ?? "")).toBe(
        input.started * 1000
      );
      expect(signal.storeStartedAt).toMatch(/\+00:00$/u);
      expect(signal.alarm).toBe(input.free === 64);
      expect(code).toBe(input.free === 64 ? 1 : 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 120 } }
);

it.effect.prop(
  "a store that isn't running or an unreadable systemd gives unknown, an unreadable journal leaves the socket files, and the counters stay alone",
  {
    free: Arbitrary.schema(Case.fields.free),
    problem: Arbitrary.schema(
      Schema.Union([
        Trouble,
        Schema.Struct({
          state: Schema.Literals(["activating", "deactivating", "failed"]),
        }),
      ])
    ),
    sockets: Arbitrary.schema(Case.fields.sockets),
  },
  ({ free, problem, sockets }) =>
    Effect.gen(function* unknown() {
      const { code, signal } = yield* diagnose({
        broken: "none",
        free,
        lines: [
          { at: 4, part: "volumes", start: "current" },
          { at: 16, part: "filer", start: "current" },
        ],
        sockets,
        started: 1_798_283_081,
        state: "active",
        trouble: "none",
        ...problem,
      });

      expect(signal.startOrder).toBe(
        "broken" in problem && problem.broken === "journalctl"
          ? fromSockets(sockets)
          : "unknown"
      );
      expect(signal.freeVolumeSlots).toBe(free);
      expect(signal.alarm).toBe(free === 64);
      expect(code).toBe(free === 64 ? 1 : 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 80 } }
);
