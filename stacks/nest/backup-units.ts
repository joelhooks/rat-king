import type { UnitProps } from "../../packages/alchemy-nest/src/systemd.ts";
import { backupRunHours } from "./backup-limits.ts";
import { backupRecoveryScript } from "./backup-recovery.ts";

export const quote = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;

export const backupLockPath = (home: string) =>
  `${home}/.config/rat-king/mailbox-backup.lock`;

export const archiveRootFlag = "--archive-root=";

export interface BackupUnitInput {
  readonly home: string;
  readonly dataRoot: string;
  readonly backupRoot: string;
  readonly version: string;
  readonly commit: string;
  readonly ready: string;
  readonly healthUrl?: string | undefined;
  readonly archiveRoot?: string | undefined;
  readonly target?: "cells" | undefined;
}

export const backupArguments = (
  input: Omit<BackupUnitInput, "ready">
): readonly string[] => [
  ...(input.target === "cells" ? ["--cells"] : []),
  ...(input.archiveRoot === undefined
    ? []
    : [`${archiveRootFlag}${input.archiveRoot}`]),
  input.dataRoot,
  input.backupRoot,
  input.version,
  input.commit,
  input.home,
  ...(input.healthUrl === undefined ? [] : [input.healthUrl]),
];

export const backupUnit = (input: BackupUnitInput): UnitProps => ({
  enabled: false,
  home: input.home,
  name: `rat-king-${input.target ?? "mailbox"}-backup.service`,
  restartOn: [input.ready],
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          `Rat King ${input.target ?? "mailbox"} consistent backup and post-publish retention`,
        ],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["Type", "oneshot"],
        [
          "ExecStart",
          `/usr/bin/flock --nonblock ${quote(backupLockPath(input.home))} /usr/local/bin/node ${quote(`${input.home}/.local/share/rat-king/bin/mailbox-backup.mjs`)} ${backupArguments(input).map(quote).join(" ")}`,
        ],
        [
          "ExecStopPost",
          `/usr/bin/python3 -c ${quote(`exec(${JSON.stringify(backupRecoveryScript)})`)} ${quote(input.dataRoot)}`,
        ],
        ["OOMPolicy", "stop"],
        ["Slice", "rat-king.slice"],
        ["MemoryHigh", "3G"],
        ["MemoryMax", "4G"],
        ["MemorySwapMax", "0"],
        ["CPUQuota", "200%"],
        ["TasksMax", "64"],
        ["Nice", "10"],
        ["UMask", "0077"],
        ["TimeoutStartSec", `${backupRunHours}h`],
        ["TimeoutStopSec", "90s"],
      ],
      name: "Service",
    },
  ],
  started: false,
});

export const backupTimer = (
  home: string,
  ready: string,
  schedule?: {
    readonly target: "cells";
    readonly calendar: string;
    readonly persistent: boolean;
  }
): UnitProps => ({
  home,
  name: `rat-king-${schedule?.target ?? "mailbox"}-backup.timer`,
  restartOn: [ready],
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          `Rat King nightly ${schedule?.target ?? "mailbox"} data backup`,
        ],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["OnCalendar", schedule?.calendar ?? "*-*-* 10:00:00 UTC"],
        ["Persistent", String(schedule?.persistent ?? true)],
        ["Unit", `rat-king-${schedule?.target ?? "mailbox"}-backup.service`],
      ],
      name: "Timer",
    },
    { lines: [["WantedBy", "default.target"]], name: "Install" },
  ],
});
