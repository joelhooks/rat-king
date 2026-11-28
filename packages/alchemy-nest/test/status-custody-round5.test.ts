import { it } from "@effect/vitest";
import {
  ByteSize,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { SystemdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import type { AlarmSettingsValue } from "../../../stacks/nest/alarm-config.ts";
import { publishMaintenanceStatus } from "../../../stacks/nest/maintenance-status.ts";

const number = Schema.Int.check(
  Schema.isBetween({ maximum: 1000, minimum: 1 })
);

const path = "/fixture/desk/status.json";

const uid = process.geteuid?.() ?? 0;

const gid = 1234;

const info = (
  type: FileSystem.File.Info["type"],
  mode: number,
  owner: Option.Option<number>,
  group: Option.Option<number>
): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: group,
  ino: Option.none(),
  mode,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  type,
  uid: owner,
});

const parent = info("Directory", 0o2750, Option.some(uid), Option.some(gid));

const file = info("File", 0o640, Option.some(uid), Option.some(gid));

const run = (
  alarm: AlarmSettingsValue,
  at: number,
  directory: FileSystem.File.Info,
  existing: FileSystem.File.Info,
  configured = true
) =>
  Effect.gen(function* probe() {
    const checks: string[] = [];

    const fs = FileSystem.makeNoop({
      lstat: (target) =>
        Effect.sync(() => {
          checks.push(target);

          return target === path ? existing : directory;
        }),
      readFileString: (target) =>
        Effect.sync(() => {
          checks.push(target);

          return '{"version":1,"windows":[]}';
        }),
    });

    const settings = configured
      ? { ...alarm, maintenanceStatusPath: path }
      : { ...alarm };

    if (!configured) {
      delete settings.maintenanceStatusPath;
    }

    const result = yield* publishMaintenanceStatus(settings, "/fixture/state", {
      at,
      consecutiveFailures: 0,
      outcome: "ok",
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(Path.layer),
      Effect.result
    );

    return { checks, result };
  });

it.effect.prop(
  "an unconfigured export never touches the filesystem",
  [SystemdAlarmSettings, number],
  ([alarm, at]) =>
    Effect.gen(function* notConfigured() {
      const result = yield* run(alarm, at, parent, file, false);
      expect(result.checks).toEqual([]);
      expect(Result.isSuccess(result.result)).toBe(true);
    })
);

it.effect.prop(
  "the status publisher requires a directory inode before looking at the previous export",
  [
    SystemdAlarmSettings,
    number,
    Schema.Literals(["File", "SymbolicLink", "Socket"]),
  ],
  ([alarm, at, type]) =>
    Effect.gen(function* wrongParentKind() {
      const result = yield* run(alarm, at, { ...parent, type }, file);
      expect(result.checks).toEqual(["/fixture/desk"]);
      expect(Result.isFailure(result.result)).toBe(true);
    })
);

it.effect.prop(
  "missing parent group evidence refuses publication before inspecting its file",
  [SystemdAlarmSettings, number],
  ([alarm, at]) =>
    Effect.gen(function* missingGroup() {
      const result = yield* run(
        alarm,
        at,
        { ...parent, gid: Option.none() },
        file
      );

      expect(result.checks).toEqual(["/fixture/desk"]);
      expect(Result.isFailure(result.result)).toBe(true);
    })
);

it.effect.prop(
  "the status directory must be owned by the publisher rather than merely have its permissions",
  [SystemdAlarmSettings, number],
  ([alarm, at]) =>
    Effect.gen(function* wrongOwner() {
      const result = yield* run(
        alarm,
        at,
        { ...parent, uid: Option.some(uid + at) },
        file
      );

      expect(result.checks).toEqual(["/fixture/desk"]);
      expect(Result.isFailure(result.result)).toBe(true);
    })
);

it.effect.prop(
  "a private status directory without its set-group bit is not accepted",
  [SystemdAlarmSettings, number],
  ([alarm, at]) =>
    Effect.gen(function* missingSetGroup() {
      const result = yield* run(alarm, at, { ...parent, mode: 0o750 }, file);
      expect(result.checks).toEqual(["/fixture/desk"]);
      expect(Result.isFailure(result.result)).toBe(true);
    })
);

it.effect.prop(
  "an existing export with the wrong type, owner, group or permissions is never replaced",
  [SystemdAlarmSettings, number],
  ([alarm, at]) =>
    Effect.gen(function* rejectPrevious() {
      for (const previous of [
        { ...file, type: "SymbolicLink" as const },
        { ...file, uid: Option.some(uid + at) },
        { ...file, gid: Option.some(gid + at) },
        { ...file, mode: 0o664 },
      ]) {
        const result = yield* run(alarm, at, parent, previous);
        expect(result.checks).toEqual(["/fixture/desk", path]);
        expect(Result.isFailure(result.result)).toBe(true);
      }
    }),
  { arbitrary: { runs: 15 } }
);
