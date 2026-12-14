import { createServer } from "node:net";

import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { describe, expect } from "vitest";

import {
  AlarmSettings,
  AlarmState,
} from "../../../stacks/nest/alarm-config.ts";
import type { AlarmKeyValue } from "../../../stacks/nest/alarm-config.ts";
import { advanceAlarm } from "../../../stacks/nest/alarm-machine.ts";
import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import {
  UPLINK_HELD_KEYS,
  UplinkHoldSettings,
  defaultGateway,
  probeUplink,
  uplinkVerdict,
} from "../../../stacks/nest/alarm-uplink.ts";
import type { UplinkFactValue } from "../../../stacks/nest/alarm-uplink.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
  firingKeys,
} from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import { healthy, recorder } from "./maintenance-fixtures.ts";

const MINUTE = 60_000;

const HOLD_MINUTES = 15;

const HOLD_MS = HOLD_MINUTES * MINUTE;

const START = Date.parse("2026-12-13T08:00:00Z");

const owners = { backup: "backup-desk", digest: "digest-desk" } as const;

const settings = Schema.decodeUnknownSync(AlarmSettings)({
  broadcast: "observer-invalid",
  enabled: false,
  launchd: {
    errorLog: "/fixture.invalid/err",
    label: "alarm.invalid",
    node: "node",
    outputLog: "/fixture.invalid/out",
    path: "/fixture.invalid/bin",
    source: "/fixture.invalid",
  },
  musterDesk: "desk-invalid",
  notify: {
    directory: "/fixture.invalid/directory.json",
    secret: "operator.invalid",
  },
  owners,
  uplinkHold: {
    minutes: HOLD_MINUTES,
    targets: [
      { host: "192.0.2.10", port: 443 },
      { host: "198.51.100.10", port: 443 },
    ],
  },
});

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const hex = (octets: readonly number[]) =>
  octets
    .toReversed()
    .map((octet) => octet.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

const header =
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";

const route = (
  iface: string,
  destination: string,
  gateway: string,
  flags: string,
  metric: number,
  mask: string
) =>
  `${iface}\t${destination}\t${gateway}\t${flags}\t0\t0\t${metric}\t${mask}\t0\t0\t0`;

describe("uplink probe", () => {
  it.prop(
    "the default gateway comes from the lowest-metric up gateway route; link routes and missing defaults give none",
    [
      Schema.Tuple([Octet, Octet, Octet, Octet]).check(
        Schema.makeFilter((octets) => octets.some((octet) => octet !== 0))
      ),
      Schema.Tuple([Octet, Octet, Octet, Octet]).check(
        Schema.makeFilter((octets) => octets.some((octet) => octet !== 0))
      ),
      Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 0 })),
    ],
    ([best, other, metric]) => {
      const table = [
        header,
        route("eth1", "00000000", hex(other), "0003", metric + 1, "00000000"),
        route("eth0", "00000000", hex(best), "0003", metric, "00000000"),
        route("eth0", "0000FEA9", "00000000", "0001", 0, "0000FFFF"),
      ].join("\n");

      expect(defaultGateway(table)).toBe(best.join("."));

      expect(
        defaultGateway(
          [
            header,
            route("eth0", "00000000", hex(best), "0001", metric, "00000000"),
            route("eth0", "0001A8C0", hex(best), "0003", metric, "00FFFFFF"),
          ].join("\n")
        )
      ).toBeNull();
    }
  );

  it.prop(
    "lan-only needs a gateway answer and silence from every internet target; a missing gateway answer is never lan-only",
    [
      Schema.NullOr(Schema.Boolean),
      Schema.Array(Schema.Boolean).check(Schema.isMinLength(1)),
    ],
    ([gateway, internet]) => {
      const verdict = uplinkVerdict(gateway, internet);

      if (gateway !== true) {
        expect(verdict).toBe("unknown");

        return;
      }

      expect(verdict).toBe(internet.some(Boolean) ? "up" : "lan-only");
    }
  );

  it("settings need at least two internet targets", () => {
    expect(
      Schema.decodeUnknownOption(UplinkHoldSettings)({
        minutes: 15,
        targets: [{ host: "192.0.2.10", port: 443 }],
      })._tag
    ).toBe("None");
  });

  it.live(
    "a TCP probe counts a connect or a refusal as an answer and silence as loss",
    () =>
      Effect.gen(function* liveProbe() {
        const listening = yield* Effect.acquireRelease(
          Effect.callback<ReturnType<typeof createServer>>((resume) => {
            const server = createServer((socket) => {
              socket.destroy();
            });

            server.listen(0, "127.0.0.1", () => {
              resume(Effect.succeed(server));
            });
          }),
          (server) =>
            Effect.callback<null>((resume) => {
              server.close(() => {
                resume(Effect.succeed(null));
              });
            })
        );

        const { port } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ port: Schema.Int })
        )(listening.address()).pipe(Effect.orDie);

        const loopback = [
          header,
          route("lo", "00000000", "0100007F", "0003", 0, "00000000"),
        ].join("\n");

        const silent = { host: "192.0.2.1", port: 9 };

        const refused = { host: "127.0.0.1", port: 1 };

        const probe = (routes: string, targets: readonly (typeof silent)[]) =>
          probeUplink(
            { gatewayPort: port, minutes: 15, targets },
            Effect.succeed(routes),
            300
          );

        expect((yield* probe(loopback, [silent, silent])).verdict).toBe(
          "lan-only"
        );

        expect((yield* probe(loopback, [silent, refused])).verdict).toBe("up");

        expect(
          (yield* probe(
            [
              header,
              route(
                "eth0",
                "00000000",
                hex([192, 0, 2, 1]),
                "0003",
                0,
                "00000000"
              ),
            ].join("\n"),
            [silent, silent]
          )).verdict
        ).toBe("unknown");

        expect((yield* probe(header, [refused, refused])).verdict).toBe(
          "unknown"
        );

        expect(
          (yield* probeUplink(
            { minutes: 15, targets: [refused, refused] },
            Effect.fail("unreadable"),
            300
          )).verdict
        ).toBe("unknown");
      }).pipe(Effect.scoped)
  );
});

const Operation = Schema.Struct({
  failing: Schema.Boolean,
  genuine: Schema.Boolean,
  minutes: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
  verdict: Schema.Literals(["up", "lan-only", "unknown"]),
});

type OperationValue = typeof Operation.Type;

const factsOf = (
  op: OperationValue,
  now: number,
  uplink: boolean,
  extra: Partial<typeof AlarmFacts.Type> = {}
): typeof AlarmFacts.Type => {
  const fact: UplinkFactValue = {
    evidence: `fixture ${op.verdict}`,
    holdMs: HOLD_MS,
    verdict: op.verdict,
  };

  return {
    ...healthy,
    instances: [],
    ...(op.failing
      ? {
          failed: ["deploy", "health"],
          measurementFailed: true,
          restoreDrill: "unavailable" as const,
        }
      : {
          restoreDrill: {
            archiveAt: now - 2 * 3_600_000,
            completedAt: now - 3_600_000,
          },
        }),
    ...(op.genuine
      ? { digest: "fail" as const, restoreDrill: "failed" as const }
      : undefined),
    ...(uplink ? { uplink: fact } : undefined),
    ...extra,
  };
};

interface Episode {
  readonly since: number;
  last: number;
  expired: boolean;
}

interface Model {
  misses: number;
  now: number;
  episode: Episode | undefined;
  fired: Set<AlarmKeyValue>;
}

interface Real {
  journal: AlarmJournalValue;
  output: ReturnType<typeof recorder>;
}

interface SentLike {
  readonly recipients: readonly string[];
  readonly text: string;
}

const keyOf = (text: string) =>
  UPLINK_HELD_KEYS.find(
    (key) => text.startsWith(`🚨 ${key} `) || text.startsWith(`✅ ${key} `)
  );

const sentKeys = (sent: readonly SentLike[], mark: "🚨" | "✅") =>
  sent.flatMap((entry) => {
    const key = keyOf(entry.text);

    return key !== undefined && entry.text.startsWith(mark) ? [key] : [];
  });

const label = (text: string) => {
  const key = keyOf(text) ?? "other";

  if (text.startsWith("🚨")) {
    return `fire ${key}`;
  }

  return text.startsWith("✅") ? `clear ${key}` : `other ${key}`;
};

const dropStaleEpisode = (model: Model) => {
  if (
    model.episode !== undefined &&
    model.now - model.episode.last >= HOLD_MS
  ) {
    model.episode = undefined;
  }
};

const advanceEpisode = (model: Model, op: OperationValue) => {
  if (op.verdict !== "lan-only") {
    return false;
  }

  const episode = model.episode ?? {
    expired: false,
    last: model.now,
    since: model.now,
  };

  episode.last = model.now;

  episode.expired ||= model.now - episode.since >= HOLD_MS;

  model.episode = episode;

  return !episode.expired;
};

const firingNow = (op: OperationValue, counted: number) => [
  ...(op.failing || op.genuine ? (["backup.restore-drill"] as const) : []),
  ...(op.genuine || (op.failing && counted >= 2)
    ? (["digest.fail"] as const)
    : []),
];

const holdable = (op: OperationValue): readonly AlarmKeyValue[] =>
  op.failing && !op.genuine ? UPLINK_HELD_KEYS : [];

const step = (op: OperationValue): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.uplink.model.tick")(
    function* run(model: Model, real: Real) {
      model.now += op.minutes * MINUTE;

      const { now } = model;

      const firingBefore = new Set(model.fired);

      const before = real.output.sent.length;

      real.journal = yield* alarmCycle(
        real.journal,
        factsOf(op, now, true),
        now,
        settings,
        real.output.ports
      );

      const sent = real.output.sent.slice(before);

      dropStaleEpisode(model);

      expect(sent.filter((entry) => entry.text.startsWith("📡"))).toEqual([]);

      const counted = op.failing ? Math.min(model.misses + 1, 2) : 0;

      const grace =
        op.verdict === "up" &&
        model.episode !== undefined &&
        !model.episode.expired;

      if (op.verdict === "up") {
        model.episode = undefined;
      }

      const holding = advanceEpisode(model, op);

      const quiet = holding || grace;

      model.misses = op.failing && quiet ? model.misses : counted;

      const held = quiet
        ? holdable(op).filter((key) => !firingBefore.has(key))
        : [];

      const raises = sentKeys(sent, "🚨");

      for (const key of sentKeys(sent, "✅")) {
        expect(model.fired.has(key)).toBe(true);

        model.fired.delete(key);
      }

      for (const key of held) {
        expect(raises).not.toContain(key);
      }

      for (const key of firingNow(op, counted)) {
        if (!held.includes(key)) {
          expect(real.journal.alarms[key]?.value).toBe("firing");
        }
      }

      for (const key of raises) {
        model.fired.add(key);
      }
    },
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () => JSON.stringify(op),
});

const runTicks = (
  ticks: readonly (readonly [number, OperationValue])[],
  extra: Partial<typeof AlarmFacts.Type> = {}
) =>
  Effect.gen(function* ticksRun() {
    const output = recorder();

    let journal = emptyJournal;

    for (const [at, op] of ticks) {
      const now = START + at * MINUTE;

      journal = yield* alarmCycle(
        journal,
        factsOf(op, now, true, extra),
        now,
        settings,
        output.ports
      );
    }

    return { journal, sent: output.sent.map((entry) => entry.text) };
  });

const tick = (
  verdict: OperationValue["verdict"],
  failing: boolean,
  genuine = false
): OperationValue => ({ failing, genuine, minutes: 1, verdict });

describe("uplink hold", () => {
  it.effect.prop(
    "lan-only under the hold holds keys not already firing, the first up cycle after it is quiet, past the hold they raise, and no uplink loss ever sends a summary",
    [
      Schema.Array(Operation).check(
        Schema.isMinLength(8),
        Schema.isMaxLength(40)
      ),
    ],
    ([operations]) =>
      Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: {
              episode: undefined,
              fired: new Set<AlarmKeyValue>(),
              misses: 0,
              now: START,
            } satisfies Model,
            real: { journal: emptyJournal, output: recorder() },
          }),
          operations.map(step)
        )
      ),
    { arbitrary: { runs: 300, seed: 20_261_213 } }
  );

  it.effect(
    "a blip shorter than the hold, even one whose first up cycle still times out, sends no notice",
    () =>
      Effect.gen(function* blip() {
        const { journal, sent } = yield* runTicks([
          [1, tick("up", false)],
          [2, tick("lan-only", true)],
          [3, tick("lan-only", true)],
          [4, tick("lan-only", true)],
          [5, tick("unknown", false)],
          [6, tick("up", true)],
          [7, tick("up", false)],
          [8, tick("up", false)],
        ]);

        expect(sent).toEqual([]);

        expect(journal.sources.uplinkLoss).toBeUndefined();

        expect(journal.sources.measurementMisses).toBeUndefined();
      })
  );

  it.effect(
    "lan-only past the hold raises both keys and sends no summary when it ends",
    () =>
      Effect.gen(function* longOutage() {
        const within = yield* runTicks(
          [0, 1, 14].map((at) => [at, tick("lan-only", true)] as const)
        );

        expect(within.sent).toEqual([]);

        const { journal, sent } = yield* runTicks([
          ...Array.from(
            { length: 21 },
            (_, at) => [at, tick("lan-only", true)] as const
          ),
          [21, tick("up", false)],
        ]);

        expect(sent.map(label)).toEqual([
          "fire backup.restore-drill",
          "fire digest.fail",
          "clear digest.fail",
          "clear backup.restore-drill",
        ]);

        expect(journal.sources.uplinkLoss).toBeUndefined();
      })
  );

  it.effect(
    "an alert already firing when the loss starts stays firing, raises once and clears once",
    () =>
      Effect.gen(function* alreadyFiring() {
        const { sent } = yield* runTicks([
          [1, tick("up", true)],
          [2, tick("lan-only", true)],
          [3, tick("lan-only", true)],
          [4, tick("up", false)],
        ]);

        expect(sent.map(label)).toEqual([
          "fire backup.restore-drill",
          "clear backup.restore-drill",
        ]);
      })
  );

  it.effect(
    "a genuine digest failure or failed drill during lan-only raises at once and is not summarised",
    () =>
      Effect.gen(function* genuine() {
        const { sent } = yield* runTicks([
          [1, tick("up", false)],
          [2, tick("lan-only", false, true)],
          [3, tick("lan-only", true, true)],
          [4, tick("up", false)],
        ]);

        expect(sent.map(label)).toEqual([
          "fire digest.fail",
          "fire backup.restore-drill",
          "clear digest.fail",
          "clear backup.restore-drill",
        ]);

        const memory = yield* runTicks(
          [
            [1, tick("lan-only", true)],
            [2, tick("lan-only", true)],
          ],
          {
            stopMemory: {
              celld: { anon: null, current: 1, max: 1, peak: 1 },
            },
          }
        );

        expect(memory.sent.map(label)).toEqual(["fire digest.fail"]);

        expect(memory.sent[0]).toContain("anonymous memory accounting");
      })
  );

  it.effect(
    "a backup cover keeps its own digest maintenance while lan-only holds only the drill",
    () =>
      Effect.gen(function* covered() {
        const backup = { end: null, start: START };

        const output = recorder();

        let journal = emptyJournal;

        const readings: string[] = [];

        for (const [at, op] of [
          [1, tick("lan-only", true)],
          [2, tick("lan-only", true)],
          [3, tick("up", false)],
        ] as const) {
          const now = START + at * MINUTE;

          const facts = factsOf(op, now, true, { backup });

          const observed = observeAlarms(journal.sources, facts, now);

          const digest = observed.readings["digest.fail"];

          readings.push(
            `${digest.status} ${digest.status === "maintenance" ? digest.evidence : ""}`
          );

          journal = yield* alarmCycle(
            journal,
            facts,
            now,
            settings,
            output.ports
          );
        }

        expect(readings[0]).toMatch(/^maintenance .*maintenance by backup/u);

        expect(readings[1]).toMatch(/^maintenance .*maintenance by backup/u);

        expect(output.sent).toEqual([]);
      })
  );

  it.effect(
    "an unknown stretch longer than the hold ends the episode silently",
    () =>
      Effect.gen(function* unknownStretch() {
        const unknowns = Array.from(
          { length: HOLD_MINUTES },
          (_, index) => [index + 2, tick("unknown", false)] as const
        );

        const lateUp = yield* runTicks([
          [1, tick("lan-only", true)],
          ...unknowns,
          [HOLD_MINUTES + 2, tick("up", true)],
        ]);

        expect(lateUp.sent.map(label)).toEqual(["fire backup.restore-drill"]);

        const fresh = yield* runTicks([
          [1, tick("lan-only", true)],
          ...unknowns,
          [HOLD_MINUTES + 2, tick("lan-only", true)],
          [HOLD_MINUTES + 3, tick("up", false)],
        ]);

        expect(fresh.sent).toEqual([]);

        const shortGap = yield* runTicks([
          [1, tick("lan-only", true)],
          ...unknowns.slice(0, HOLD_MINUTES - 2),
          [HOLD_MINUTES, tick("up", true)],
        ]);

        expect(shortGap.sent).toEqual([]);
      })
  );

  it.prop(
    "firingKeys names exactly the keys the real machine treats as already raised",
    [
      AlarmState,
      Schema.Int.check(Schema.isBetween({ maximum: 60, minimum: 0 })),
    ],
    ([state, minutes]) => {
      const now = state.context.lastSent + minutes * MINUTE;

      const journal = { ...emptyJournal, alarms: { "digest.fail": state } };

      const next = advanceAlarm(
        state,
        {
          evidence: "fixture",
          severity: state.context.severity,
          status: "firing",
        },
        now,
        120 * MINUTE
      );

      expect(firingKeys(journal).includes("digest.fail")).toBe(
        next.notice !== "fire"
      );
    }
  );

  it.effect.prop(
    "a mid-loss journal in the live release's shape decodes, keeps holding, ends quietly, and is written back in a shape that release still reads",
    [
      Schema.Int.check(
        Schema.isBetween({ maximum: HOLD_MINUTES - 3, minimum: 1 })
      ),
      Schema.Array(Schema.Literals(UPLINK_HELD_KEYS)),
    ],
    ([age, keys]) =>
      Effect.gen(function* releaseJournal() {
        const JournalJson = Schema.fromJsonString(AlarmJournal);

        const now = START + age * MINUTE;

        const since = START;

        const held = [...new Set(keys)].map((key) => ({
          evidence: `fixture ${key}`,
          key,
        }));

        const Fields = Schema.Record(Schema.String, Schema.Unknown);

        const empty = yield* Schema.decodeUnknownEffect(Fields)(
          JSON.parse(yield* Schema.encodeEffect(JournalJson)(emptyJournal))
        );

        const sources = yield* Schema.decodeUnknownEffect(Fields)(
          empty.sources
        );

        const written = JSON.stringify({
          ...empty,
          sources: {
            ...sources,
            uplinkLoss: { expired: false, held, last: now - MINUTE, since },
          },
        });

        const decoded = yield* Schema.decodeEffect(JournalJson)(written);

        expect(decoded.sources.uplinkLoss).toEqual({
          expired: false,
          held,
          last: now - MINUTE,
          since,
        });

        const output = recorder();

        const holding = yield* alarmCycle(
          decoded,
          factsOf(tick("lan-only", true), now, true),
          now,
          settings,
          output.ports
        );

        expect(holding.sources.uplinkLoss?.since).toBe(since);

        const rewritten = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            sources: Schema.Struct({
              uplinkLoss: Schema.Struct({
                expired: Schema.Boolean,
                held: Schema.Array(
                  Schema.Struct({
                    evidence: Schema.String,
                    key: Schema.Literals(UPLINK_HELD_KEYS),
                  })
                ),
                last: Schema.Finite,
                since: Schema.Finite,
              }),
            }),
          })
        )(JSON.parse(yield* Schema.encodeEffect(JournalJson)(holding)));

        expect(rewritten.sources.uplinkLoss.last).toBe(now);

        const ended = yield* alarmCycle(
          holding,
          factsOf(tick("up", false), now + MINUTE, true),
          now + MINUTE,
          settings,
          output.ports
        );

        expect(output.sent).toEqual([]);

        expect(ended.sources.uplinkLoss).toBeUndefined();
      })
  );

  it.effect("a dead gateway never holds", () =>
    Effect.gen(function* gatewayDown() {
      const { journal } = yield* runTicks([
        [0, tick("unknown", true)],
        [1, tick("unknown", true)],
      ]);

      expect(journal.alarms["digest.fail"]?.value).toBe("firing");

      expect(journal.alarms["backup.restore-drill"]?.value).toBe("firing");
    })
  );

  it.effect.prop(
    "without the uplink field a lan-only world raises exactly like an up world, and no uplink state is kept",
    [Schema.Array(Operation).check(Schema.isMaxLength(20))],
    ([operations]) =>
      Effect.gen(function* absent() {
        const plain = recorder();

        const up = recorder();

        let withoutField = emptyJournal;

        let upEverywhere = emptyJournal;

        let now = START;

        for (const op of operations) {
          now += op.minutes * MINUTE;

          withoutField = yield* alarmCycle(
            withoutField,
            factsOf(op, now, false),
            now,
            settings,
            plain.ports
          );

          upEverywhere = yield* alarmCycle(
            upEverywhere,
            factsOf({ ...op, verdict: "up" }, now, true),
            now,
            settings,
            up.ports
          );

          expect(
            observeAlarms(emptySources, factsOf(op, now, false), now).readings
          ).toEqual(
            observeAlarms(
              emptySources,
              factsOf({ ...op, verdict: "up" }, now, true),
              now
            ).readings
          );
        }

        expect(plain.sent).toEqual(up.sent);

        expect(withoutField).toEqual(upEverywhere);

        expect(withoutField.sources.uplinkLoss).toBeUndefined();
      }),
    { arbitrary: { runs: 100 } }
  );
});
