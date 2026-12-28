import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect } from "vitest";

import { collectAlarmFacts } from "../../../stacks/nest/alarm-collector.ts";
import {
  SystemdAlarmSettings,
  AlarmState,
} from "../../../stacks/nest/alarm-config.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import {
  backupAlarmFacts,
  backupFailurePhase,
  backupRunReading,
} from "../../../stacks/nest/backup-run.ts";
import {
  FleetDigest,
  decodeDigestHistoryLine,
} from "../../../stacks/nest/digest-config.ts";
import { composeDigest } from "../../../stacks/nest/digest.ts";
import {
  assess,
  digestFrom,
  backupAgeHours,
  parseShow,
  retentionRefusedFrom,
  serviceLimits,
  stopMsFrom,
  summarize,
  unixInstant,
} from "../../../stacks/nest/health.ts";
import type { HealthFacts } from "../../../stacks/nest/health.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import {
  healthy as alarmFacts,
  recorder,
  settings,
} from "./maintenance-fixtures.ts";
import {
  day,
  epoch,
  integer,
  minute,
  positive,
} from "./nest-rule-generators.ts";

const at = DateTime.makeUnsafe;

const run = {
  endedAt: null,
  memoryPeak: null,
  result: "success",
  startedAt: null,
  stopMs: null,
} satisfies NonNullable<HealthFacts["backup"]["lastRun"]>;

const healthy = (now: number): HealthFacts => ({
  backup: {
    lastRun: null,
    newest: { ageHours: 0, archiveBytes: 1, format: 4, name: "example" },
    nextRun: null,
  },
  health: { latencyMs: 0, status: 200 },
  listeners: null,
  objectHistory: [{ at: at(now - day - minute), bytes: 1, volumes: 1 }],
  observedAt: at(now),
  retention: null,
  services: { celld: null, seaweedfs: null },
  storage: {
    objects: {
      bytes: 1,
      collection: "rat-king-cells",
      deleteCount: 0,
      fileCount: 1,
      volumes: 1,
    },
    slots: null,
  },
  unavailable: {},
});

const due = Date.parse("2026-10-08T10:00:00Z");

it.effect.prop(
  "one failed backup mails its owner or broadcast, not the pager or a second digest notice, and only a completed retry clears it",
  [
    Schema.Boolean,
    Schema.Literals(["exit-code", "timeout", "oom-kill", "signal"]),
    Schema.Literals(["preflight", "copying", "publishing", "budget", "broken"]),
  ],
  ([owned, result, phase]) =>
    Effect.gen(function* backupAlarm() {
      const now = due + 30 * minute;
      const base = healthy(now);

      const marker =
        phase === "preflight"
          ? "BACKUP_STEP_FAILED preflight"
          : {
              broken: "BACKUP_EPOCHS_FAILED\nBACKUP_STATE recovering",
              budget: "BACKUP_EPOCHS_BUDGET\nBACKUP_STATE recovering",
              copying: "BACKUP_STATE copying",
              publishing: "BACKUP_STATE publishing",
            }[phase];

      const failed = {
        ...base,
        backup: {
          ...base.backup,
          lastRun: {
            ...run,
            endedAt: at(now),
            failurePhase: backupFailurePhase(marker),
            result,
            startedAt: at(due),
          },
        },
      };

      const digest = digestFrom(failed);
      const line = composeDigest(digest, DateTime.formatIso(at(now)));
      expect(line.status).toBe("fail");

      const saved = yield* decodeDigestHistoryLine(
        yield* Schema.encodeEffect(Schema.fromJsonString(FleetDigest))(line)
      );

      const output = recorder();

      const config = owned
        ? { ...settings, owners: { "backup.run": "keeper" } }
        : settings;

      const cycle = (
        journal: typeof emptyJournal,
        facts: HealthFacts | null,
        elapsed: number
      ) =>
        alarmCycle(
          journal,
          { ...alarmFacts, ...backupAlarmFacts(facts, saved) },
          now + elapsed * minute,
          config,
          output.ports
        );

      const first = yield* cycle(emptyJournal, failed, 0);

      const restored = yield* Schema.decodeUnknownEffect(AlarmState)(
        first.alarms["backup.run"]
      );

      const repeated = yield* cycle(
        { ...first, alarms: { ...first.alarms, "backup.run": restored } },
        failed,
        121
      );

      const missing = yield* cycle(repeated, null, 122);
      const retry = { ...run, startedAt: at(now + 123 * minute) };

      const running = yield* cycle(
        missing,
        { ...base, backup: { ...base.backup, lastRun: retry } },
        124
      );

      const recipient = owned ? "keeper" : settings.broadcast;
      expect(output.sent).toHaveLength(1);
      expect(output.sent[0]).toMatchObject({
        key: "backup.run",
        recipients: [recipient],
      });
      expect(output.sent[0]?.text).toContain(
        "Mail answering; newest archive unconfirmed; last good backup age unknown"
      );
      expect(output.sent[0]?.text).toContain(
        {
          broken: "mailbox selection failed",
          budget: "exceeded the time or space budget",
          copying: "during the mail stop",
          preflight: "before stopping mail",
          publishing: "after mail restarted",
        }[phase]
      );

      if (phase === "budget" || phase === "broken") {
        expect(output.sent[0]?.text).toContain("desk's approval today");
        expect(output.sent[0]?.text).not.toContain("retry after repair");
      }

      const again = yield* cycle(
        running,
        {
          ...failed,
          backup: {
            ...failed.backup,
            lastRun: {
              ...failed.backup.lastRun,
              endedAt: at(now + 125 * minute),
              startedAt: retry.startedAt,
            },
          },
          observedAt: at(now + 125 * minute),
        },
        125
      );

      expect(output.sent).toHaveLength(2);
      expect(output.sent[1]?.text).toContain("Backup failed");

      yield* cycle(
        again,
        {
          ...base,
          backup: {
            ...base.backup,
            lastRun: {
              ...retry,
              endedAt: at(now + 129 * minute),
              startedAt: at(now + 126 * minute),
            },
          },
          observedAt: at(now + 130 * minute),
        },
        130
      );
      expect(output.sent.at(2)).toMatchObject({
        key: "backup.run",
        recipients: [recipient],
      });
      expect(output.sent.at(2)?.text).toContain("cleared");
      expect(output.pages).toEqual([]);

      const mixed = composeDigest(digest, line.at, {
        reasons: ["doctor failed"],
        status: "fail",
      });

      expect(backupAlarmFacts(failed, mixed).digest).toBe("fail");
      expect(
        backupAlarmFacts(
          failed,
          composeDigest(
            digestFrom({
              ...failed,
              mirrorLagSeconds: 400,
              observedAt: at(now + 10 * minute),
            }),
            line.at
          )
        ).digest
      ).toBe("fail");
    })
);

it.effect.prop(
  "fresh failed unit evidence reaches the alarm collector even when mail health is down",
  [StageConfig, ShipSettings, SystemdAlarmSettings],
  ([base, ship, alarm]) =>
    Effect.gen(function* backupCollector() {
      const now = due + minute;
      const input = healthy(now);

      const digest = digestFrom({
        ...input,
        backup: {
          ...input.backup,
          lastRun: {
            ...run,
            endedAt: at(now),
            result: "timeout",
            startedAt: at(due),
          },
        },
        health: { ...input.health, status: 503 },
      });

      const facts = yield* collectAlarmFacts(
        {
          ...base,
          alarm: {
            broadcast: alarm.broadcast,
            enabled: true,
            musterDesk: alarm.musterDesk,
            notify: alarm.notify,
            owners: {},
            systemd: alarm.systemd,
          },
          ship,
        },
        Effect.succeed(digest),
        Effect.succeed(null),
        undefined,
        undefined,
        { doctor: () => Effect.succeed({ reasons: [], status: "ok" as const }) }
      );

      expect(facts.backupRun?.status).toBe("firing");

      if (facts.backupRun?.status === "firing") {
        expect(facts.backupRun.evidence).toContain("Mail health not confirmed");
      }
    }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  { arbitrary: { runs: 3 } }
);

it.prop(
  "a retry crossing the scheduled start holds stale alerts, then needs a new archive to clear",
  [integer(46, 240)],
  ([elapsed]) => {
    const now = due + elapsed * minute;
    const base = healthy(now);
    const lastRun = { ...run, startedAt: at(due - 300 * minute) };

    const newest = {
      ageHours: 40,
      archiveBytes: 1,
      format: 4,
      name: "previous",
    };

    const active = { ...base, backup: { ...base.backup, lastRun, newest } };

    const done = {
      ...base,
      backup: { ...active.backup, lastRun: { ...lastRun, endedAt: at(now) } },
    };

    const digest = (facts: HealthFacts) =>
      backupAlarmFacts(
        facts,
        composeDigest(digestFrom(facts), DateTime.formatIso(at(now)))
      ).digest;

    expect(backupRunReading(active).status).toBe("unknown");
    expect(digest(active)).toBe("warn");
    expect(digest(done)).toBe("fail");
    expect(backupRunReading(done).status).toBe("unknown");
    expect(
      backupRunReading({
        ...done,
        backup: { ...done.backup, newest: { ...newest, ageHours: 1 } },
      }).status
    ).toBe("ok");
  }
);

it.prop(
  "empty unit history after a restart does not certify a success or clear a prior failure",
  [Schema.Literals(["", "unknown", "success"])],
  ([result]) => {
    const base = healthy(due + 90 * minute);
    const backup = { ...base.backup, lastRun: { ...run, result } };

    expect(backupRunReading({ ...base, backup }).status).toBe("unknown");
  }
);

it.prop(
  "a missed start needs readable unit and share observations, even after ten hours",
  [Schema.Boolean, integer(45, 720)],
  ([share, elapsed]) => {
    const base = healthy(due + elapsed * minute);

    const facts = {
      ...base,
      backup: { ...base.backup, newest: null },
      unavailable: share
        ? { "backup.lastRun": "offline" }
        : { "backup.newest": "offline" },
    };

    expect(backupRunReading(facts).status).toBe("unknown");
  }
);

it.effect.prop(
  "each missed night alerts once after failure or success, even with gaps in unit readings",
  [Schema.Boolean, integer(601, 1200)],
  ([failed, elapsed]) =>
    Effect.gen(function* missedNights() {
      const output = recorder();

      const lastRun = {
        ...run,
        endedAt: at(due + minute),
        result: failed ? "exit-code" : "success",
        startedAt: at(due),
      };

      let journal = emptyJournal;

      for (const night of [0, 1, 2]) {
        const now = due + night * day + elapsed * minute;
        const base = healthy(now);

        const newest = {
          ageHours: (now - due) / (60 * minute) + (failed ? 24 : 0),
          archiveBytes: 1,
          format: 4,
          name: "example",
        };

        for (const [step, gap] of [false, true, false].entries()) {
          const backup = {
            ...base.backup,
            lastRun: gap ? null : lastRun,
            newest,
          };

          const unavailable = gap
            ? { "backup.lastRun": "offline" }
            : base.unavailable;

          const facts = { ...base, backup, unavailable };

          journal = yield* alarmCycle(
            journal,
            { ...alarmFacts, ...backupAlarmFacts(facts, null) },
            now + step * minute,
            settings,
            output.ports
          );
        }

        expect(output.sent).toHaveLength(night + Number(failed));

        if (night > 0) {
          expect(output.sent.at(-1)?.text).toContain(
            "No evidence the scheduled backup started"
          );
        }
      }
    })
);

it.prop(
  "a skipped timer fires after 45 minutes despite yesterday's success, but an active ten-hour run does not",
  [integer(0, 599)],
  ([elapsed]) => {
    const base = healthy(due + elapsed * minute);

    const latest = {
      ageHours: 18 + elapsed / 60,
      archiveBytes: 1,
      format: 4,
      name: "example",
    };

    const missed = {
      ...base,
      backup: {
        ...base.backup,
        lastRun: {
          ...run,
          endedAt: at(due - day + 360 * minute),
          startedAt: at(due - day),
        },
        newest: latest,
      },
    };

    expect(backupRunReading(missed).status).toBe(
      elapsed < 45 ? "ok" : "firing"
    );
    expect(assess(missed).status).toBe(elapsed < 45 ? "ok" : "fail");
    expect(
      backupRunReading({
        ...missed,
        backup: { ...missed.backup, lastRun: { ...run, startedAt: at(due) } },
      }).status
    ).toBe("unknown");
  }
);

it.prop(
  "mirror evidence older than five minutes or missing fails the fleet digest",
  [epoch, positive],
  ([now, excess]) => {
    const base = healthy(now);

    expect(assess({ ...base, mirrorLagSeconds: 300 }).status).toBe("ok");
    expect(assess({ ...base, mirrorLagSeconds: 300 + excess }).status).toBe(
      "fail"
    );
    expect(
      assess({ ...base, unavailable: { "backup.mirror": "missing" } }).status
    ).toBe("fail");
  }
);

it.prop(
  "only mirror alarms get five minutes to catch up after the bounded backup stop",
  [epoch, positive, Schema.Boolean],
  ([now, excess, missing]) => {
    const base = healthy(now);
    const lastRun = { ...run, endedAt: at(now), startedAt: at(now - minute) };
    const backup = { ...base.backup, lastRun };

    const evidence = missing
      ? { unavailable: { "backup.mirror": "missing" } }
      : { mirrorLagSeconds: 300 + excess };

    const sample = { ...base, ...evidence, backup };

    for (const offset of [-1, 0, 5 * minute]) {
      const digest = assess({ ...sample, observedAt: at(now + offset) });
      expect(digest.status).toBe("ok");
      expect(digest.reasons).toHaveLength(1);
      expect(digest.reasons[0]).toMatch(
        /^maintenance by backup: cells mirror/u
      );
    }

    expect(
      assess({ ...sample, observedAt: at(now + 5 * minute + excess) }).status
    ).toBe("fail");
    expect(
      assess({ ...sample, backup: { ...backup, newest: null } }).status
    ).toBe("fail");
    expect(
      assess({
        ...sample,
        health: { latencyMs: 1, status: 503 },
        observedAt: at(now + 1),
      }).status
    ).toBe("fail");
  }
);

it.prop(
  "stop duration warns at one millisecond over the budget, not at the budget",
  [epoch, positive],
  ([now, excess]) => {
    const base = healthy(now);

    const stop = (stopMs: number) =>
      assess({
        ...base,
        backup: { ...base.backup, lastRun: { ...run, stopMs } },
      });

    expect(stop(75_000)).toEqual({ reasons: [], status: "ok" });
    expect(stop(75_000 + excess)).toEqual({
      reasons: [`backup stop ${75_000 + excess} ms`],
      status: "warn",
    });
  }
);

it.prop(
  "an expected listener count differs from either an undercount or an overcount",
  [epoch, positive, positive],
  ([now, count, difference]) => {
    for (const [actual, expected] of [
      [count, count + difference],
      [count + difference, count],
    ] as const) {
      expect(
        assess({ ...healthy(now), listeners: { count: actual, expected } })
      ).toEqual({
        reasons: [`listeners ${actual}/${expected}`],
        status: "fail",
      });
    }
  }
);

it.prop(
  "a foreign listener is a warn line, never a failure, when the declared count balances",
  [epoch, positive],
  ([now, count]) => {
    const foreign = [`foreign listener on port ${count}`];
    expect(
      assess({
        ...healthy(now),
        listeners: { count, expected: count, foreign },
      })
    ).toEqual({ reasons: foreign, status: "warn" });
  }
);

it.prop(
  "critical storage alarms cannot be covered by a backup stop",
  [epoch, integer(1, 60)],
  ([now, elapsed]) => {
    const base = healthy(now);

    const facts = {
      ...base,
      backup: {
        ...base.backup,
        lastRun: { ...run, startedAt: at(now - elapsed * minute) },
      },
      health: { latencyMs: null, status: null },
      storage: { ...base.storage, slots: { alarm: true, free: 100, max: 100 } },
    };

    expect(assess(facts)).toEqual({
      reasons: ["storage alarm", "maintenance by backup: health unreachable"],
      status: "fail",
    });
  }
);

it.prop(
  "free-slot warnings clear at exactly one-quarter capacity",
  [epoch, positive],
  ([now, quarter]) => {
    const base = healthy(now);
    const max = quarter * 4;

    const assessSlots = (free: number) =>
      assess({
        ...base,
        storage: { ...base.storage, slots: { alarm: false, free, max } },
      });

    expect(assessSlots(quarter)).toEqual({ reasons: [], status: "ok" });
    expect(assessSlots(quarter - 1)).toEqual({
      reasons: [`free volume slots ${quarter - 1}/${max}`],
      status: "warn",
    });
  }
);

it.prop(
  "a known restart counter warns independently of how old the service start is",
  [epoch, integer(1, 24), positive, Schema.Literals(["celld", "seaweedfs"])],
  ([now, days, nRestarts, name]) => {
    const facts = healthy(now);

    const unit = {
      activeEnterTimestamp: at(now - days * day),
      activeState: "active",
      nRestarts,
    };

    expect(
      assess({ ...facts, services: { ...facts.services, [name]: unit } })
    ).toEqual({
      reasons: [`${name} restarted ${nRestarts} times`],
      status: "warn",
    });
  }
);

it.prop(
  "an explicitly ended backup no longer explains an unreachable HTTP probe",
  [epoch, positive],
  ([ended, lag]) => {
    const base = healthy(ended);

    const evaluate = (now: number) =>
      assess({
        ...base,
        backup: {
          ...base.backup,
          lastRun: {
            ...run,
            endedAt: at(ended),
            startedAt: at(ended - minute),
          },
        },
        health: { latencyMs: null, status: null },
        observedAt: at(now),
      });

    expect(evaluate(ended)).toEqual({
      reasons: ["maintenance by backup: health unreachable"],
      status: "ok",
    });
    expect(evaluate(ended + lag)).toEqual({
      reasons: ["health unreachable"],
      status: "fail",
    });
  }
);

it.prop(
  "capacity and retention warnings survive alongside a harder health failure",
  [epoch, integer(500, 599)],
  ([now, status]) => {
    const base = healthy(now);
    expect(
      assess({
        ...base,
        backup: {
          ...base.backup,
          lastRun: { ...run, precopyCapacity: true, retentionRefused: true },
        },
        health: { latencyMs: null, status },
      })
    ).toEqual({
      reasons: [
        `health ${status}`,
        "backup copy used >75% of its time limit",
        "backup retention refused",
      ],
      status: "fail",
    });
  }
);

it.prop(
  "a matching backup invocation cannot hide an unreadable unrelated measurement",
  [epoch, positive],
  ([now, id]) => {
    const base = healthy(now);
    const field = `probe-${id}`;
    expect(
      assess({
        ...base,
        backup: {
          ...base.backup,
          lastRun: { ...run, startedAt: at(now - minute) },
        },
        unavailable: { [field]: "timed out" },
      })
    ).toEqual({ reasons: [`${field} unavailable: timed out`], status: "warn" });
  }
);

it.prop(
  "the digest summary distinguishes a measured zero from missing telemetry",
  [epoch, positive],
  ([now, max]) => {
    const base = healthy(now);

    const values = {
      ...base,
      backup: { ...base.backup, lastRun: { ...run, stopMs: 0 } },
      listeners: { count: 0, expected: max },
      storage: { ...base.storage, slots: { alarm: false, free: 0, max } },
    };

    const summary = summarize({ ...values, ...assess(values) });
    expect(summary).toContain(`listeners 0/${max}`);
    expect(summary).toContain(`slots 0/${max}`);
    expect(summary).toContain("stop 0ms");
  }
);

it.prop(
  "systemd show parsing keeps nested equals in values and lets a later measurement win",
  [positive, positive],
  ([a, b]) => {
    const parsed = parseShow(
      `Unknown line\nMode= old=${a}\nMode= new=${b} \nOther=${a}`
    );

    expect([...parsed]).toEqual([
      ["Mode", `new=${b}`],
      ["Other", `${a}`],
    ]);
  }
);

it.prop(
  "service caps above the safe integer boundary retain their exact decimal form",
  [integer(1, 60_000)],
  ([extra]) => {
    const cap = String(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(extra));
    expect(serviceLimits(new Map([["MemoryMax", cap]]))).toEqual({
      memoryMax: cap,
    });
  }
);

const processProps = (value: string) =>
  new Map([
    ["MainPID", value],
    ["MemoryMax", "infinity"],
  ]);

it.prop(
  "a malformed PID is unknown, whereas zero positively reports no main process",
  [positive],
  ([pid]) => {
    expect(serviceLimits(processProps(`${pid}garbage`))).toEqual({
      memoryMax: "infinity",
    });
    expect(serviceLimits(processProps("0"))).toEqual({
      mainPidPresent: false,
      memoryMax: "infinity",
    });
    expect(serviceLimits(processProps(String(pid)))).toEqual({
      mainPidPresent: true,
      memoryMax: "infinity",
    });
  }
);

it.prop(
  "Unix service timestamps remain second-based even when systemd supplies a fraction",
  [integer(1_700_000_000, 1_900_000_000), positive],
  ([seconds, fraction]) => {
    expect(unixInstant(`@${seconds}.${fraction}`)).toEqual(at(seconds * 1000));
    expect(unixInstant(`${seconds}.${fraction}`)).toBeNull();
  }
);

it.prop(
  "backup age is derived from the archive timestamp rather than its suffix",
  [positive, integer(1, 120)],
  ([id, hours]) => {
    const created = Date.UTC(2026, 0, 1, 12, 34, 56);
    expect(
      backupAgeHours(
        `20260101T123456.${id}Z-example`,
        at(created + hours * 60 * minute)
      )
    ).toBe(hours);
  }
);

it.prop(
  "retention alarms from an earlier publication do not taint the latest one",
  [positive, positive],
  ([older, newer]) => {
    const journal = `BACKUP_PUBLISHED ${older}\nBACKUP_RETENTION_ALARM expired\nBACKUP_PUBLISHED ${newer}`;
    expect(retentionRefusedFrom(journal)).toBe(false);
    expect(
      retentionRefusedFrom(`${journal}\nBACKUP_RETENTION_ALARM current`)
    ).toBe(true);
  }
);

it.prop(
  "stop duration comes from the latest well-formed receipt, not from an earlier entry",
  [positive, positive],
  ([older, latest]) => {
    expect(
      stopMsFrom(
        `BACKUP_STOP_MS ${older}\nBACKUP_STOP_MS ${latest}\nBACKUP_STOP_MS missing`
      )
    ).toBe(latest);
  }
);
