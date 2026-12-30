import { DateTime, Schema } from "effect";

import type { UnitProps } from "../../packages/alchemy-nest/src/systemd.ts";
import { restoreDrillFailureScript } from "./restore-drill-receipts.ts";

const drill = {
  day: "Wed",
  hour: 13,
  startHours: 4,
  stopMinutes: 5,
  weekDay: 3,
  zone: "America/Los_Angeles",
};

const schedule = `${drill.day} *-*-* ${drill.hour}:00:00 ${drill.zone}`;

export const restoreDrillCovers = (at: DateTime.Utc) => {
  const local = DateTime.toParts(DateTime.setZoneNamedUnsafe(at, drill.zone));
  const minutes = (local.hour - drill.hour) * 60 + local.minute;

  return (
    local.weekDay === drill.weekDay &&
    minutes >= 0 &&
    minutes <= drill.startHours * 60 + drill.stopMinutes
  );
};

const service = "rat-king-restore-drill.service";

const quote = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;

const absolute = Schema.String.check(Schema.isPattern(/^\/[^\p{Cc}]+$/u));

export const WeeklyRestoreDrill = Schema.Struct({
  source: absolute,
  stageFile: absolute,
});

export const WeeklyRestoreDrillLaunch = Schema.Struct({
  ...WeeklyRestoreDrill.fields,
  node: absolute,
  receipts: absolute,
  scratchParent: absolute,
});

export const restoreDrillService = (
  input: typeof WeeklyRestoreDrillLaunch.Type & {
    readonly home: string;
    readonly ready: string;
  }
): UnitProps => ({
  enabled: false,
  home: input.home,
  name: service,
  restartOn: [input.ready],
  scope: "user",
  sections: [
    {
      lines: [["Description", "Rat King mailbox restore drill launcher"]],
      name: "Unit",
    },
    {
      lines: [
        ["Type", "oneshot"],
        [
          "ExecStartPre",
          `${quote(":/usr/bin/test")} -r ${quote(`${input.source}/stacks/nest/backup-format.py`)}`,
        ],
        [
          "ExecStart",
          `${quote(`:${input.node}`)} ${quote(`${input.source}/stacks/nest/cli.ts`)} restore-drill-weekly ${quote(input.receipts)}`,
        ],
        [
          "ExecStopPost",
          `${quote(":/usr/bin/python3")} -I -c ${quote(`exec(${JSON.stringify(restoreDrillFailureScript)})`)} ${quote(input.receipts)}`,
        ],
        ["Environment", quote(`RAT_KING_STAGE_CONFIG=${input.stageFile}`)],
        ["Environment", quote(`HOME=${input.home}`)],
        ["Environment", "PATH=/usr/bin:/bin"],
        ["Environment", "LANG=C.UTF-8"],
        ["Nice", "10"],
        ["MemoryHigh", "3G"],
        ["IOReadBandwidthMax", `${quote(input.scratchParent)} 150M`],
        ["IOWriteBandwidthMax", `${quote(input.scratchParent)} 150M`],
        ["UMask", "0077"],
        ["TimeoutStartSec", `${drill.startHours}h`],
        ["TimeoutStopSec", `${drill.stopMinutes}min`],
        ["KillMode", "control-group"],
        ["StandardOutput", "journal"],
        ["StandardError", "journal"],
      ],
      name: "Service",
    },
  ],
  started: false,
});

export const restoreDrillTimer = (home: string, ready: string): UnitProps => ({
  home,
  name: "rat-king-restore-drill.timer",
  restartOn: [ready],
  scope: "user",
  sections: [
    {
      lines: [["Description", "Rat King weekly mailbox restore drill"]],
      name: "Unit",
    },
    {
      lines: [
        ["OnCalendar", schedule],
        ["Persistent", "false"],
        ["Unit", service],
      ],
      name: "Timer",
    },
    { lines: [["WantedBy", "timers.target"]], name: "Install" },
  ],
});
