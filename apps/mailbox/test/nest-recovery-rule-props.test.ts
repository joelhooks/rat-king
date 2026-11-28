import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import {
  epoch,
  integer,
  positive,
} from "../../../packages/alchemy-nest/test/nest-rule-generators.ts";
import { Turn } from "../../../packages/lexicon/turns.ts";
import { AlarmRefused } from "../../../stacks/nest/alarm-refusal.ts";
import {
  crashBackoffMs,
  crashCycle,
  freshCrashes,
} from "../../../stacks/nest/turn-crashes.ts";
import type {
  CrashJournalValue,
  CrashNotice,
  CrashPorts,
} from "../../../stacks/nest/turn-crashes.ts";

const attempts = integer(1, 40);

const jitter = integer(0, 100);

it.prop(
  "crash retries double before reaching the backoff cap",
  [integer(1, 8), jitter],
  ([n, percent]) => {
    expect(crashBackoffMs(n + 1, percent / 100)).toBe(
      2 * crashBackoffMs(n, percent / 100)
    );
  }
);

it.prop(
  "crash retry plateaus at ten minutes before jitter",
  [integer(10, 200)],
  ([n]) => {
    expect(crashBackoffMs(n, 0)).toBe(600_000);
  }
);

it.prop(
  "more jitter reduces delay but cannot reduce it below half the base",
  [attempts, integer(0, 99), integer(1, 100)],
  ([n, low, delta]) => {
    const base = crashBackoffMs(n, 0);
    const high = Math.min(100, low + delta);
    const delay = crashBackoffMs(n, high / 100);
    expect(delay).toBeLessThan(crashBackoffMs(n, low / 100));
    expect(delay).toBeGreaterThanOrEqual(base / 2);
  }
);

it.prop(
  "a restored journal without a positive attempt count still waits two seconds at zero jitter",
  [integer(-100, 0)],
  ([n]) => {
    expect(crashBackoffMs(n, 0)).toBe(2000);
  }
);

const notice = (
  generation: number,
  agent = "fixture-reader",
  owner = "fixture-owner"
): CrashNotice => ({
  owner,
  record: Schema.decodeUnknownSync(Turn)({
    $type: "sh.mschf.agentgraph.turn",
    agent,
    at: "2026-01-01T00:00:00Z",
    generation,
    session: "fixture-session",
    state: "crashed",
    turnId: "fixture-session:0",
    version: "0.1",
  }),
});

it.prop(
  "crash deduplication uses the generation and not the owner or session",
  [positive, positive],
  ([generation, id]) => {
    const original = notice(generation);

    const newer = notice(
      generation,
      original.record.agent,
      `fixture-successor-${id}`
    );

    expect(freshCrashes([original, newer], new Set())).toEqual([
      [`fixture-reader:${generation}`, newer],
    ]);
  }
);

it.prop(
  "a known crash does not suppress the next generation of the same reader",
  [positive, positive],
  ([generation, delta]) => {
    const next = notice(generation + delta);
    expect(
      freshCrashes(
        [notice(generation), next],
        new Set([`fixture-reader:${generation}`])
      )
    ).toEqual([[`fixture-reader:${generation + delta}`, next]]);
  }
);

it.prop(
  "one reader's known generation cannot suppress other readers at that generation",
  [positive, positive],
  ([generation, id]) => {
    const name = `fixture-peer-${id}`;
    const peer = notice(generation, name);
    expect(
      freshCrashes(
        [notice(generation), peer],
        new Set([`fixture-reader:${generation}`])
      )
    ).toEqual([[`${name}:${generation}`, peer]]);
  }
);

const journal = (
  pending: CrashJournalValue<string>["pending"] = []
): CrashJournalValue<string> => ({ pending, sent: [], version: "0.1" });

const ports = (
  overrides: Partial<CrashPorts<string, string, never>> = {}
): CrashPorts<string, string, never> => ({
  prepare: (record) => Effect.succeed(record.owner),
  readdress: (_record, successor) => Effect.succeed(successor),
  save: () => Effect.void,
  send: () => Effect.void,
  ...overrides,
});

it.effect.prop(
  "crash retry never sends a pending delivery before nextAt",
  [positive, positive],
  ([id, nextAt]) =>
    Effect.gen(function* notDue() {
      const prior = journal([
        { delivery: `fixture-${id}`, key: `fixture:${id}`, nextAt },
      ]);

      const result = yield* crashCycle(
        [],
        prior,
        ports({ send: () => Effect.die("delivery was not due") })
      );

      expect(result).toEqual(prior);
    })
);

it.effect.prop(
  "a newly prepared crash is journaled before send and removed after settlement",
  [positive],
  ([id]) =>
    Effect.gen(function* persistenceOrder() {
      const key = `fixture-reader:${id}`;
      const trace: string[] = [];

      const result = yield* crashCycle(
        [notice(id)],
        journal(),
        ports({
          save: (value) =>
            Effect.sync(() => {
              trace.push(value.pending.length > 0 ? "pending" : "settled");
            }),
          send: (delivery) =>
            Effect.sync(() => {
              trace.push(delivery);
            }),
        })
      );

      expect(trace).toEqual(["pending", "fixture-owner", "settled"]);
      expect(result).toEqual({ pending: [], sent: [key], version: "0.1" });
    })
);

it.effect.prop(
  "transient delivery failure retains the exact sealed delivery and increments its retry count",
  [positive, integer(1, 20)],
  ([id, count]) =>
    Effect.gen(function* retainsDelivery() {
      const pending = {
        attempts: count,
        delivery: `sealed-fixture-${id}`,
        key: `fixture:${id}`,
      };

      const result = yield* crashCycle(
        [],
        journal([pending]),
        ports({ send: () => Effect.fail("temporary failure") })
      );

      expect(result.sent).toEqual([]);
      expect(result.pending).toMatchObject([
        { ...pending, attempts: count + 1 },
      ]);
      expect(result.pending[0]?.nextAt).toBeGreaterThan(0);
    })
);

it.effect.prop(
  "a retired owner with a successor reseals once without marking delivery complete",
  [positive],
  ([id]) =>
    Effect.gen(function* readdresses() {
      const key = `fixture-reader:${id}`;
      const record = notice(id);
      const successor = `fixture-successor-${id}`;

      const result = yield* crashCycle(
        [],
        journal([{ delivery: "old-delivery", key, notice: record }]),
        ports({
          send: () =>
            Effect.fail(new AlarmRefused({ code: "Retired", successor })),
        })
      );

      expect(result).toEqual({
        pending: [
          {
            delivery: successor,
            key,
            notice: { ...record, owner: successor },
            readdressed: true,
          },
        ],
        sent: [],
        version: "0.1",
      });
    })
);

it.effect.prop(
  "a refusal after readdressing settles the key rather than following another successor",
  [positive],
  ([id]) =>
    Effect.gen(function* noSecondRedirect() {
      const key = `fixture-reader:${id}`;
      const successor = `fixture-successor-${id}`;

      const result = yield* crashCycle(
        [],
        journal([
          {
            delivery: "old-delivery",
            key,
            notice: notice(id),
            readdressed: true,
          },
        ]),
        ports({
          readdress: () => Effect.die("attempted a second readdress"),
          send: () =>
            Effect.fail(new AlarmRefused({ code: "Retired", successor })),
        })
      );

      expect(result).toMatchObject({
        dropped: [{ key }],
        pending: [],
        sent: [key],
      });
      expect(result.dropped?.[0]?.reason).toContain("no further delivery");
    })
);

const scriptPath = fileURLToPath(
  new URL("../../../stacks/nest/reader-heartbeats.py", import.meta.url).href
);

const isolatedHeartbeatFunctions = `
import ast, datetime, json, pathlib, sys
from types import SimpleNamespace
path, operation = sys.argv[1:]
source = ast.parse(pathlib.Path(path).read_text(), filename=path)
body = [node for node in source.body if isinstance(node, ast.FunctionDef) or (
    isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "REUSE_SLACK_SECONDS" for target in node.targets)
)]
scope = dict(datetime=datetime, json=json)
exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), scope)
values = json.load(sys.stdin)
result = []
for value in values:
    if operation == "started_epoch":
        result.append(scope[operation](value))
        continue
    scope.update(
        subprocess=SimpleNamespace(run=lambda *args, **kw: SimpleNamespace(stdout=value["elapsed"]), SubprocessError=RuntimeError),
        time=SimpleNamespace(time=lambda: value.get("now", 0)),
        os=SimpleNamespace(kill=lambda *args: None),
    )
    result.append(scope[operation](123, value["started"]) if operation == "alive" else scope[operation](123))
print(json.dumps(result))
`;

const pythonProperty = { arbitrary: { runs: 15 }, timeout: 30_000 };

const evaluate = (
  op: "alive" | "elapsed_seconds" | "started_epoch",
  values: readonly unknown[]
) =>
  Effect.gen(function* runIsolatedHeartbeatFunctions() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const text = yield* spawner.string(
      ChildProcess.make(
        "python3",
        ["-I", "-c", isolatedHeartbeatFunctions, scriptPath, op],
        {
          stdin: Stream.succeed(
            new TextEncoder().encode(JSON.stringify(values))
          ),
        }
      )
    );

    return yield* Schema.decodeEffect(
      Schema.fromJsonString(
        Schema.Array(Schema.Union([Schema.Boolean, Schema.Finite, Schema.Null]))
      )
    )(text);
  }).pipe(Effect.timeout("5 seconds"), Effect.provide(NodeServices.layer));

const pad = (part: number) => `${part}`.padStart(2, "0");

it.effect.prop(
  "heartbeat ps elapsed parsing handles minute, hour, and day prefixes",
  [integer(1, 90), integer(1, 23), integer(0, 59), integer(0, 59)],
  ([days, hours, minutes, seconds]) =>
    Effect.gen(function* elapsedFormats() {
      const short = `${pad(minutes)}:${pad(seconds)}`;
      const long = `${pad(hours)}:${short}`;
      const minuteSeconds = minutes * 60 + seconds;
      const hourSeconds = hours * 3600 + minuteSeconds;

      const result = yield* evaluate("elapsed_seconds", [
        { elapsed: short },
        { elapsed: long },
        { elapsed: `${days}-${long}` },
      ]);

      expect(result).toEqual([
        minuteSeconds,
        hourSeconds,
        days * 86_400 + hourSeconds,
      ]);
    }),
  pythonProperty
);

it.effect.prop(
  "blank ps output cannot be interpreted as a process that just started",
  [integer(1, 40), Schema.Literals([" ", "\t", "\n"])],
  ([length, whitespace]) =>
    Effect.gen(function* blankElapsed() {
      expect(
        yield* evaluate("elapsed_seconds", [
          { elapsed: whitespace.repeat(length) },
        ])
      ).toEqual([null]);
    }),
  pythonProperty
);

it.effect.prop(
  "heartbeat UTC timestamps preserve fractional seconds",
  [epoch],
  ([at]) =>
    Effect.gen(function* fractionalStart() {
      const startedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
      expect(
        yield* evaluate("started_epoch", [JSON.stringify({ startedAt })])
      ).toEqual([at / 1000]);
    }),
  pythonProperty
);

it.effect.prop(
  "heartbeat start parsing treats malformed shapes and timestamps as unknown",
  [positive],
  ([id]) =>
    Effect.gen(function* malformedStart() {
      const result = yield* evaluate("started_epoch", [
        `{invalid-${id}`,
        "[]",
        JSON.stringify({ startedAt: id }),
        JSON.stringify({ startedAt: `not-a-date-${id}` }),
      ]);

      expect(result).toEqual([null, null, null, null]);
    }),
  pythonProperty
);

it.effect.prop(
  "PID reuse slack admits exactly two minutes but not one second more",
  [integer(1_700_000_000, 1_900_000_000), integer(1, 59)],
  ([now, elapsed]) =>
    Effect.gen(function* pidReuse() {
      const start = now - elapsed;
      const base = { elapsed: `00:${pad(elapsed)}`, now };

      const result = yield* evaluate("alive", [
        { ...base, started: start - 120 },
        { ...base, started: start - 121 },
      ]);

      expect(result).toEqual([true, false]);
    }),
  pythonProperty
);
