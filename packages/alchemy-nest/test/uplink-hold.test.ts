import { createServer } from "node:net";

import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { describe, expect } from "vitest";

import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import type { AlarmKeyValue } from "../../../stacks/nest/alarm-config.ts";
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
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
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
  minutes: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
  verdict: Schema.Literals(["up", "lan-only", "unknown"]),
});

type OperationValue = typeof Operation.Type;

const factsOf = (
  op: OperationValue,
  now: number,
  uplink: boolean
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
    ...(uplink ? { uplink: fact } : undefined),
  };
};

interface Model {
  misses: number;
  now: number;
  since: number | undefined;
  held: Set<AlarmKeyValue>;
  fired: Set<AlarmKeyValue>;
}

interface Real {
  journal: AlarmJournalValue;
  output: ReturnType<typeof recorder>;
}

const keyOf = (text: string) =>
  UPLINK_HELD_KEYS.find(
    (key) => text.startsWith(`🚨 ${key} `) || text.startsWith(`✅ ${key} `)
  );

const sentKeys = (
  sent: readonly { readonly text: string }[],
  mark: "🚨" | "✅"
) =>
  sent.flatMap((entry) => {
    const key = keyOf(entry.text);

    return key !== undefined && entry.text.startsWith(mark) ? [key] : [];
  });

const checkSummaries = (
  model: Model,
  op: OperationValue,
  summaries: readonly {
    readonly recipients: readonly string[];
    readonly text: string;
  }[]
) => {
  if (op.verdict !== "up") {
    expect(summaries).toHaveLength(0);

    return;
  }

  expect(summaries).toHaveLength(model.held.size > 0 ? 1 : 0);

  const [summary] = summaries;

  if (summary !== undefined) {
    expect(new Set(summary.recipients)).toEqual(
      new Set(
        [...model.held].map((key) =>
          key === "digest.fail" ? owners.digest : owners.backup
        )
      )
    );

    for (const key of model.held) {
      expect(summary.text).toContain(key);
    }
  }

  model.since = undefined;
  model.held = new Set();
};

const checkHold = (
  model: Model,
  op: OperationValue,
  journal: AlarmJournalValue,
  holding: boolean,
  raises: readonly AlarmKeyValue[]
) => {
  if (holding) {
    expect(raises).toEqual([]);

    if (op.failing) {
      model.held.add("backup.restore-drill");
    }

    if (op.failing && model.misses >= 2) {
      model.held.add("digest.fail");
    }

    return;
  }

  if (!op.failing) {
    return;
  }

  expect(journal.alarms["backup.restore-drill"]?.value).toBe("firing");

  if (model.misses >= 2) {
    expect(journal.alarms["digest.fail"]?.value).toBe("firing");
  }
};

const step = (op: OperationValue): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.uplink.model.tick")(
    function* run(model: Model, real: Real) {
      model.now += op.minutes * MINUTE;

      const { now } = model;

      const before = real.output.sent.length;

      real.journal = yield* alarmCycle(
        real.journal,
        factsOf(op, now, true),
        now,
        settings,
        real.output.ports
      );

      const sent = real.output.sent.slice(before);

      model.misses = op.failing ? Math.min(model.misses + 1, 2) : 0;

      checkSummaries(
        model,
        op,
        sent.filter((entry) => entry.text.startsWith("📡"))
      );

      if (op.verdict === "lan-only") {
        model.since ??= now;
      }

      const holding =
        op.verdict === "lan-only" &&
        model.since !== undefined &&
        now - model.since < HOLD_MS;

      const raises = sentKeys(sent, "🚨");

      const clears = sentKeys(sent, "✅");

      for (const key of clears) {
        expect(model.fired.has(key)).toBe(true);

        model.fired.delete(key);
      }

      checkHold(model, op, real.journal, holding, raises);

      for (const key of raises) {
        model.fired.add(key);
      }
    },
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () => JSON.stringify(op),
});

const runFailing = (
  verdict: OperationValue["verdict"],
  minutes: readonly number[]
) =>
  Effect.gen(function* ticks() {
    const output = recorder();

    let journal = emptyJournal;

    for (const at of minutes) {
      const now = START + at * MINUTE;

      journal = yield* alarmCycle(
        journal,
        factsOf({ failing: true, minutes: 1, verdict }, now, true),
        now,
        settings,
        output.ports
      );
    }

    return { journal, output };
  });

describe("uplink hold", () => {
  it.effect.prop(
    "lan-only under the hold holds both keys, past it or with the uplink up they raise, and an ended held episode sends exactly one summary",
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
              fired: new Set<AlarmKeyValue>(),
              held: new Set<AlarmKeyValue>(),
              misses: 0,
              now: START,
              since: undefined,
            } satisfies Model,
            real: { journal: emptyJournal, output: recorder() },
          }),
          operations.map(step)
        )
      ),
    { arbitrary: { runs: 200, seed: 20_261_213 } }
  );

  it.effect(
    "a short blip with failed measurements sends nothing during the loss and one summary after it",
    () =>
      Effect.gen(function* blip() {
        const output = recorder();

        let journal = emptyJournal;

        const ticks: readonly OperationValue[] = [
          { failing: false, minutes: 1, verdict: "up" },
          { failing: true, minutes: 1, verdict: "lan-only" },
          { failing: true, minutes: 1, verdict: "lan-only" },
          { failing: true, minutes: 1, verdict: "lan-only" },
          { failing: false, minutes: 1, verdict: "up" },
          { failing: false, minutes: 1, verdict: "up" },
        ];

        let now = START;

        for (const op of ticks) {
          now += op.minutes * MINUTE;

          journal = yield* alarmCycle(
            journal,
            factsOf(op, now, true),
            now,
            settings,
            output.ports
          );
        }

        expect(output.sent).toHaveLength(1);

        expect(output.sent[0]?.text).toContain("digest.fail");

        expect(output.sent[0]?.text).toContain("backup.restore-drill");

        expect(output.sent[0]?.text).toContain("(180 seconds)");

        expect(journal.sources.uplinkLoss).toBeUndefined();
      })
  );

  it.effect(
    "lan-only past the hold raises both keys, and a dead gateway never holds",
    () =>
      Effect.gen(function* longOutage() {
        const within = yield* runFailing("lan-only", [0, 1, 14]);

        expect(within.output.sent).toEqual([]);

        const past = yield* runFailing("lan-only", [0, 1, 14, 15]);

        expect(past.journal.alarms["digest.fail"]?.value).toBe("firing");

        expect(past.journal.alarms["backup.restore-drill"]?.value).toBe(
          "firing"
        );

        const gatewayDown = yield* runFailing("unknown", [0, 1]);

        expect(gatewayDown.journal.alarms["digest.fail"]?.value).toBe("firing");

        expect(gatewayDown.journal.alarms["backup.restore-drill"]?.value).toBe(
          "firing"
        );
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
