import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Path, Schema, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  LaunchdAlarmSettings,
  SystemdAlarmSettings,
} from "../../../stacks/nest/alarm-config.ts";
import {
  alarmPlist,
  alarmServiceDoctor,
  alarmUnit,
  checkAlarmService,
  stageAlarmCheck,
} from "../../../stacks/nest/alarm-service.ts";
import {
  configDoctor,
  stageDoctor,
} from "../../../stacks/nest/config-doctor.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";

const spawner = (
  response: (args: ChildProcess.StandardCommand["args"]) => {
    code: number;
    text: string;
  }
) =>
  ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die("Expected a supervisor probe");
    }

    const { code, text } = response(command.args);

    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        pid: ChildProcessSpawner.ProcessId(1),
        stderr: Stream.empty,
        stdin: Sink.drain,
        stdout: Stream.succeed(new TextEncoder().encode(text)),
        unref: Effect.succeed(Effect.void),
      })
    );
  });

it.prop(
  "the alarm plist escapes config paths without moving them into argv",
  [StageConfig, LaunchdAlarmSettings, Schema.Int],
  ([base, alarm, n]) => {
    const plist = alarmPlist({ ...base, alarm }, `/fixture/${n}-a&b<c>d".json`);

    expect(plist).toContain(
      `<key>RAT_KING_STAGE_CONFIG</key><string>/fixture/${n}-a&amp;b&lt;c&gt;d&quot;.json</string>`
    );

    const argv =
      /<key>ProgramArguments<\/key><array>(?<args>.*?)<\/array>/su.exec(plist)
        ?.groups?.args;

    expect(argv).toContain("<string>alarm</string>");
    expect(argv).not.toContain(`/${n}-a&amp;b`);
  }
);

it.prop(
  "launchd keeps separate append destinations and supervises the alarm across exit",
  [StageConfig, LaunchdAlarmSettings, Schema.Int],
  ([base, alarm, n]) => {
    const launchd = {
      ...alarm.launchd,
      errorLog: `/fixture/${n}/err`,
      outputLog: `/fixture/${n}/out`,
    };

    const plist = alarmPlist(
      { ...base, alarm: { ...alarm, launchd } },
      "/fixture/stage.json"
    );

    expect(plist).toContain(
      `<key>StandardOutPath</key><string>${launchd.outputLog}</string><key>StandardErrorPath</key><string>${launchd.errorLog}</string>`
    );
    expect(plist).toContain(
      "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>60</integer>"
    );
  }
);

it.prop(
  "the wrong supervisor renderer emits no service definition",
  [StageConfig, LaunchdAlarmSettings, SystemdAlarmSettings],
  ([base, launchd, systemd]) => {
    expect(alarmUnit({ alarm: launchd }, "/fixture/stage.json")).toBe("");
    expect(alarmPlist({ ...base, alarm: systemd }, "/fixture/stage.json")).toBe(
      ""
    );
  }
);

it.effect.prop(
  "launchd only counts a complete running state line after a successful probe",
  [LaunchdAlarmSettings, Schema.Int, Schema.Boolean, Schema.Boolean],
  ([alarm, n, exact, ok]) =>
    Effect.gen(function* launchdState() {
      const service = yield* checkAlarmService(alarm).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner(() => ({
            code: ok ? 0 : 1,
            text: `fixture-${n}\n\tstate = running${exact ? "" : " soon"}\n`,
          }))
        )
      );

      expect(service).toEqual({ active: exact && ok, kind: "launchd" });
    })
);

it.effect.prop(
  "systemd with an empty response is unknown even after exit zero",
  [SystemdAlarmSettings, Schema.Boolean],
  ([alarm, active]) =>
    Effect.gen(function* unknownProbe() {
      const service = yield* checkAlarmService(alarm).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner((args) => ({
            code: 0,
            text: args.includes("is-active") && active ? "active\n" : " \n",
          }))
        )
      );

      expect(service).toEqual({
        active: active ? true : null,
        enabled: null,
        kind: "systemd",
      });
    })
);

it.effect.prop(
  "a timed-out systemd probe stays unknown and cannot mask the other probe's known failure",
  [SystemdAlarmSettings, Schema.Boolean],
  ([alarm, activeStalls]) =>
    Effect.gen(function* partialSupervisor() {
      const entered = yield* Deferred.make<null>();
      const normal = spawner(() => ({ code: 3, text: "inactive\n" }));

      const child = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("Expected one systemd command");
        }

        return command.args.includes("is-active") === activeStalls
          ? Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never))
          : normal.spawn(command);
      });

      const pending = yield* alarmServiceDoctor({
        ...alarm,
        enabled: true,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, child),
        Effect.forkChild
      );

      yield* Deferred.await(entered);
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(pending);
      expect(result).toEqual({
        reasons: activeStalls
          ? [
              "Alarm systemd service active check unavailable",
              "Alarm systemd service is not enabled",
            ]
          : [
              "Alarm systemd service is not active",
              "Alarm systemd service enabled check unavailable",
            ],
        service: {
          active: activeStalls ? null : false,
          enabled: activeStalls ? false : null,
          kind: "systemd",
        },
        status: "fail",
      });
    }),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "an intentionally disabled alarm reports probe facts without making the doctor fail",
  [SystemdAlarmSettings, Schema.Boolean],
  ([alarm, active]) =>
    Effect.gen(function* disabledAlarm() {
      const result = yield* alarmServiceDoctor({
        ...alarm,
        enabled: false,
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner((args) => ({
            code: 0,
            text:
              args.includes("is-active") && active ? "active\n" : "inactive\n",
          }))
        )
      );

      expect(result).toMatchObject({
        reasons: [],
        service: { active, enabled: false },
        status: "ok",
      });
    })
);

it.effect.prop(
  "stage alarm check refuses to run readings without an alarm configuration",
  [StageConfig],
  ([stage]) => {
    const { alarm: _alarm, ...base } = stage;

    return Effect.gen(function* noAlarm() {
      expect(
        yield* stageAlarmCheck(
          base,
          Effect.die("Must not read observers")
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("Must not probe"))
          ),
          Effect.flip
        )
      ).toMatchObject({ reason: "Alarm configuration required" });
    });
  }
);

it.effect.prop(
  "missing doctor configuration is a failure before any supervisor or child access",
  [StageConfig],
  ([stage]) => {
    const { doctor: _doctor, ...base } = stage;

    return Effect.gen(function* noDoctor() {
      const result = yield* configDoctor(base).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Must not spawn"))
        ),
        Effect.provide(Path.layer)
      );

      expect(result).toEqual({
        reasons: ["Pi config doctor host configuration is missing"],
        status: "fail",
      });
    });
  }
);

it.effect.prop(
  "stage doctor keeps the worst independent verdict and both reasons",
  [
    StageConfig,
    SystemdAlarmSettings,
    Schema.Literals(["ok", "warn", "fail"]),
    Schema.Literals(["ok", "warn", "fail"]),
  ],
  ([base, alarm, pi, supervisor]) =>
    Effect.gen(function* combinedDoctor() {
      const result = yield* stageDoctor(
        { ...base, alarm: { ...alarm, enabled: true } },
        () => Effect.succeed({ reasons: ["fixture inspection"], status: pi })
      ).pipe(
        Effect.provide(Path.layer),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner((args) => ({
            code: 0,
            text: args.includes("is-active")
              ? "active\n"
              : { fail: "disabled\n", ok: "enabled\n", warn: "" }[supervisor],
          }))
        )
      );

      const severity = ["ok", "warn", "fail"];
      expect(result.status).toBe(
        severity[Math.max(severity.indexOf(pi), severity.indexOf(supervisor))]
      );
      expect(result.reasons[0]).toBe("fixture inspection");
      expect(result.reasons).toHaveLength(supervisor === "ok" ? 1 : 2);
    })
);
