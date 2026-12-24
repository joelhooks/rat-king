import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  ConfigProvider,
  Effect,
  FileSystem,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { RestartEvent } from "../../../stacks/nest/ship-config.ts";
import type { RestartSettings } from "../../../stacks/nest/ship-config.ts";
import {
  guardedShell,
  observeShipDeploy,
  restartScript,
} from "../../../stacks/nest/ship-restart.ts";
import { testLayer } from "../src/host-shell.ts";
import { localExec } from "../src/local-exec.ts";
import { RestartCause } from "../src/systemd.ts";

const fixture = String.raw`#!/usr/bin/env python3
import json, os, pathlib, sys
path = pathlib.Path(os.environ['FIXTURE_STATE'])
value = json.loads(path.read_text())
if 'show' in sys.argv:
    if '--value' in sys.argv:
        backup = 'backup.invalid.service' in sys.argv
        print('active' if value.get('backup' if backup else 'busy') else 'inactive')
    else:
        active = value.get('state','active')
        if 'MainPID' in sys.argv and value['id']=='after': active = value.get('final',active)
        print('ActiveState='+active+'\nMainPID=17\nInvocationID='+value['id']+'\nRequires=store.invalid.service\nNames=cell.invalid.service alias.invalid.service\nActiveEnterTimestampMonotonic='+str(value['enter'])+'\nActiveExitTimestampMonotonic='+str(value['exit']))
elif 'restart' in sys.argv:
    value.update(id='after',exit=1000000,enter=1000000+value['duration']*1000000)
    if value.get('fresh'): value.update(enter=999999000000)
    path.write_text(json.dumps(value))
`;

const run = Effect.fn("Test.shipGuard")(function* run(
  input: {
    age: number;
    hour: number;
    start?: number;
    end?: number;
    busy: boolean;
    backup?: boolean;
    override?: string;
    unrelated?: boolean;
    duration: number;
    cascade?: boolean;
    noop?: boolean;
    phase?: "done" | "restarting";
    resume?: boolean;
    state?: string;
    final?: string;
    old?: boolean;
    locked?: boolean;
    underLock?: string;
  },
  mode: "probe" | "restart"
) {
  const fs = yield* FileSystem.FileSystem;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "guard.invalid-" })
  );

  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.writeFileString(`${root}/bin/systemctl`, fixture);
  yield* fs.chmod(`${root}/bin/systemctl`, 0o700);
  yield* fs.writeFileString(
    `${root}/state.json`,
    JSON.stringify({
      backup: input.backup === true,
      busy: input.busy,
      duration: input.duration,
      enter:
        input.phase === "restarting" && input.old !== true
          ? 999_999_000_000
          : 1000,
      exit: 0,
      final: input.final,
      fresh: input.phase === "restarting",
      id: "before",
      state: input.state,
    })
  );
  const now = 1_577_836_800 + input.hour * 3600;
  const marker = `${root}/marker.json`;

  const seeded = JSON.stringify({
    phase: input.phase ?? "done",
    sha: (input.resume === true ? "a" : "b").repeat(40),
    started: now - input.age * 3600,
  });

  yield* fs.writeFileString(marker, seeded);

  let restart: typeof RestartSettings.Type = {
    backupUnit: "backup.invalid.service",
    lock: `${root}/backup.lock`,
    marker,
    unit: "cell.invalid.service",
    units: ["maintenance.invalid.service"],
  };

  if (input.start !== undefined && input.end !== undefined) {
    restart = {
      ...restart,
      window: { endHourUTC: input.end, startHourUTC: input.start },
    };
  }

  const base = {
    events: `${root}/events.jsonl`,
    restart,
    sha: "a".repeat(40),
  };

  const attempt =
    input.override === undefined ? base : { ...base, override: input.override };

  let unit =
    input.cascade === true ? "store.invalid.service" : "cell.invalid.service";

  if (input.unrelated === true) {
    unit = "other.invalid.service";
  }

  const prefix = `import time; time.time=lambda:${now}; time.monotonic=lambda:1000000\n`;

  const observeLock = `import fcntl,json,pathlib
flock = fcntl.flock
def inspect_lock(file,flags):
    flock(file,flags)
    root = pathlib.Path(file.name).parent
    (root/'sample-locked').touch()
    state = root/'state.json'
    if ${JSON.stringify(input.underLock ?? "")}:
        state.write_text(json.dumps(dict(json.loads(state.read_text()), final=${JSON.stringify(input.underLock ?? "")})))
fcntl.flock = inspect_lock
`;

  const exec = yield* localExec;

  const local = (argv: readonly string[]) =>
    exec.exec([
      "env",
      `PATH=${root}/bin:/usr/bin:/bin`,
      `FIXTURE_STATE=${root}/state.json`,
      ...argv,
    ]);

  const command = local([
    "python3",
    "-c",
    prefix + restartScript,
    JSON.stringify(attempt),
    mode,
    "systemctl",
    "--user",
    input.noop === true ? "start" : "restart",
    unit,
  ]);

  const deploy = Effect.gen(function* deployFixture() {
    const result = yield* command;

    return { ...result, immediate: yield* fs.readFileString(marker) };
  });

  yield* fs.writeFileString(base.events, "");

  const result = yield* input.final === undefined
    ? deploy
    : observeShipDeploy(true)(deploy).pipe(
        Effect.provide([
          testLayer({
            exec: (argv) => {
              const lock =
                input.locked === true
                  ? `import fcntl; guard=open(${JSON.stringify(restart.lock)},'a'); fcntl.flock(guard,fcntl.LOCK_EX)\n`
                  : "";

              return local([
                "python3",
                "-c",
                prefix + lock + observeLock + argv[2],
                ...argv.slice(3),
              ]);
            },
            mkdir: () => Effect.void,
            purgeRoots: [],
            read: () => Effect.die("Unexpected file read"),
            remove: () => Effect.void,
            rmdir: () => Effect.void,
            stat: () => Effect.die("Unexpected file stat"),
            write: () => Effect.void,
          }),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RAT_KING_SHIP_ATTEMPT: JSON.stringify(attempt),
            })
          ),
        ])
      );

  return {
    ...result,
    marker: yield* fs.readFileString(marker),
    sampleLocked: yield* fs.exists(`${root}/sample-locked`),
    seeded,
  };
});

const forms = [
  { args: ["restart", "cell.invalid.service"], guarded: true },
  { absolute: true, args: ["restart", "cell.invalid"], guarded: true },
  { args: ["start", "cell.invalid"], guarded: true },
  { args: ["stop", "store.invalid"], guarded: true },
  { absolute: true, args: ["try-restart", "cell.invalid"], guarded: true },
  { args: ["reload-or-restart", "cell.invalid.service"], guarded: true },
  { args: ["reload-or-try-restart", "cell.invalid"], guarded: true },
  { args: ["try-reload-or-restart", "cell.invalid"], guarded: true },
  { args: ["condrestart", "cell.invalid"], guarded: true },
  { args: ["force-reload", "cell.invalid"], guarded: true },
  { args: ["kill", "alias.invalid"], guarded: true },
  { args: ["freeze", "cell.invalid"], guarded: true },
  { args: ["reload", "cell.invalid"], guarded: true },
  { args: ["disable", "cell.invalid", "--now"], guarded: true },
  { args: ["enable", "--now", "/units/cell.invalid.service"], guarded: true },
  { args: ["mask", "--now", "cell.invalid"], guarded: true },
  { args: ["reenable", "--now", "cell.invalid"], guarded: true },
  { args: ["restart", "cell*.service"], guarded: true },
  { args: ["reload-or-restart", "--marked"], guarded: true },
  { args: ["isolate", "maintenance.invalid.target"], guarded: true },
  {
    args: ["start", "--job-mode=isolate", "maintenance.invalid.target"],
    guarded: true,
  },
  { args: ["exit"], guarded: true },
  { args: ["show", "cell.invalid"], guarded: false },
  { args: ["disable", "cell.invalid"], guarded: false },
  { args: ["restart", "other.invalid"], guarded: false },
  { args: ["restart", "cell.invalid.socket"], guarded: false },
];

it.live(
  "guards lifecycle argv at the shell and defers them while the backup runs",
  () =>
    Effect.gen(function* backupGuardArgv() {
      const fs = yield* FileSystem.FileSystem;
      const local = yield* localExec;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const program = `${root}/systemctl`;
      const state = `${root}/state.json`;
      const events = `${root}/events.jsonl`;

      yield* fs.writeFileString(program, fixture, { mode: 0o700 });
      yield* fs.writeFileString(
        state,
        JSON.stringify({
          backup: true,
          duration: 1,
          enter: 1000,
          exit: 0,
          id: "before",
        })
      );

      const shell = yield* guardedShell({
        exec: (argv) =>
          local.exec([
            "env",
            `PATH=${root}:/usr/bin:/bin`,
            `FIXTURE_STATE=${state}`,
            ...argv,
          ]),
        mkdir: () => Effect.void,
        purgeRoots: [],
        read: () => Effect.die("Unexpected file read"),
        remove: () => Effect.void,
        rmdir: () => Effect.void,
        stat: () => Effect.die("Unexpected file stat"),
        write: () => Effect.void,
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RAT_KING_SHIP_ATTEMPT: JSON.stringify({
                events,
                restart: {
                  backupUnit: "backup.invalid.service",
                  lock: `${root}/backup.lock`,
                  marker: `${root}/marker.json`,
                  unit: "cell.invalid.service",
                  units: ["maintenance.invalid.service"],
                },
                sha: "a".repeat(40),
              }),
            })
          )
        )
      );

      for (const form of forms) {
        yield* fs.writeFileString(events, "");

        const argv = [
          form.absolute === true ? program : "systemctl",
          "--user",
          ...form.args,
        ];

        const result = yield* shell.exec(argv).pipe(Effect.result);
        const recorded = yield* fs.readFileString(events);

        expect(Result.isFailure(result), argv.join(" ")).toBe(form.guarded);
        expect(recorded.includes("backup is running"), argv.join(" ")).toBe(
          form.guarded
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const hour = Schema.Int.check(Schema.isBetween({ maximum: 23, minimum: 0 }));

it.live.prop(
  "restart policy defers, rather than fails, only outside its window, while maintenance is active or while a backup runs; a recent marker never defers",
  [
    Schema.Struct({
      age: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 0 })),
      backup: Schema.Boolean,
      busy: Schema.Boolean,
      end: hour,
      hour,
      start: hour,
    }),
  ],
  ([input]) =>
    Effect.scoped(
      Effect.gen(function* policy() {
        const result = yield* run({ ...input, duration: 0 }, "probe");

        const inWindow =
          input.start === input.end ||
          (input.start < input.end
            ? input.hour >= input.start && input.hour < input.end
            : input.hour >= input.start || input.hour < input.end);

        expect(result.code).toBe(
          inWindow && !input.busy && !input.backup ? 0 : 75
        );

        expect(result.marker).toBe(result.seeded);

        if (result.code === 75) {
          const next = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Struct({ retryAt: Schema.Number }))
          )(result.stdout);

          expect(next.retryAt).toBeGreaterThan(
            1_577_836_800 + input.hour * 3600
          );
        }
      })
    ).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.live.prop(
  "restart receipts observe the entire target stopping-to-active interval, including dependency cascades; idempotent starts are not restarts",
  [
    Schema.Struct({
      cascade: Schema.Boolean,
      duration: Schema.Int.check(
        Schema.isBetween({ maximum: 120, minimum: 1 })
      ),
      noop: Schema.Boolean,
    }),
  ],
  ([input]) =>
    Effect.scoped(
      Effect.gen(function* observation() {
        const result = yield* run(
          { ...input, age: 12, busy: false, hour: 12 },
          "restart"
        );

        expect(result.code).toBe(0);

        const observed = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({
              code: Schema.Number,
              durationSeconds: Schema.Number,
              restarted: Schema.Boolean,
            })
          )
        )(result.stdout);

        expect(observed.restarted).toBe(!input.noop);
        expect(observed.durationSeconds).toBe(input.noop ? 0 : input.duration);
      })
    ).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.live.prop(
  "a running backup refuses a restart with what failed, why and the next call; an override restarts and is recorded with its reason",
  [
    Schema.Struct({
      override: Schema.NonEmptyString,
      reason: Schema.Literals(["probe", "restart"]),
    }),
  ],
  ([input]) =>
    Effect.scoped(
      Effect.gen(function* backupRunning() {
        const base = {
          age: 12,
          backup: true,
          busy: false,
          duration: 1,
          hour: 12,
        };

        const refused = yield* run(base, input.reason);
        expect(refused.code).toBe(75);

        const deferral = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({
              reason: Schema.String,
              retryAt: Schema.Number,
            })
          )
        )(refused.stdout);

        expect(deferral.reason).toContain("backup is running");
        expect(deferral.reason).toContain("loses mail");
        expect(deferral.reason).toContain("RAT_KING_SHIP_RESTART_OVERRIDE");
        expect(deferral.retryAt).toBe(1_577_836_800 + 12 * 3600 + 60);
        expect(refused.marker).toBe(refused.seeded);

        const forced = yield* run(
          { ...base, override: input.override },
          input.reason
        );

        expect(forced.code).toBe(0);

        if (input.reason === "restart") {
          expect(JSON.parse(forced.stdout)).toMatchObject({
            override: input.override,
          });
        }
      })
    ).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.live.prop(
  "only a ship restart of the target moves the marker: probes and unrelated commands leave it untouched",
  [Schema.Struct({ unrelated: Schema.Boolean })],
  ([input]) =>
    Effect.scoped(
      Effect.gen(function* markerOwnership() {
        const base = {
          age: 1,
          busy: false,
          duration: 1,
          hour: 12,
          unrelated: input.unrelated,
        };

        const probe = yield* run(base, "probe");
        expect(probe.marker).toBe(probe.seeded);

        const restart = yield* run(base, "restart");
        expect(restart.code).toBe(0);
        expect(restart.marker === restart.seeded).toBe(input.unrelated);
      })
    ).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const decodeMarker = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      phase: Schema.String,
      sha: Schema.String,
      started: Schema.Number,
    })
  )
);

it.live.prop(
  "an idempotent start reconciles the previous marker with actual activity without changing its identity",
  [Schema.Int.check(Schema.isBetween({ maximum: 72, minimum: 1 }))],
  ([age]) =>
    Effect.gen(function* reconcile() {
      const base = { age, busy: false, duration: 1, hour: 12, noop: true };
      const active = yield* run({ ...base, phase: "restarting" }, "restart");
      expect(decodeMarker(active.marker)).toEqual({
        ...decodeMarker(active.seeded),
        phase: "done",
      });

      for (const state of [
        { state: "activating" },
        { final: "active", old: true },
      ]) {
        const unchanged = yield* run(
          { ...base, phase: "restarting", ...state },
          "restart"
        );

        expect(decodeMarker(unchanged.immediate)).toEqual(
          decodeMarker(unchanged.seeded)
        );
        expect(decodeMarker(unchanged.marker)).toEqual(
          decodeMarker(unchanged.seeded)
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.live.prop(
  "a resumed restart keeps its start time and finishes only when the final ship sample sees active",
  [Schema.Int.check(Schema.isBetween({ maximum: 72, minimum: 1 }))],
  ([age]) =>
    Effect.gen(function* finishRestart() {
      for (const [final, locked] of [
        ["active", false],
        ["activating", false],
        ["active", true],
      ] as const) {
        const result = yield* run(
          {
            age,
            busy: false,
            duration: 1,
            final,
            hour: 12,
            locked,
            phase: "restarting",
            resume: true,
            state: "activating",
          },
          "restart"
        );

        const original = decodeMarker(result.seeded);
        expect(decodeMarker(result.immediate)).toEqual(original);
        expect(decodeMarker(result.marker)).toEqual({
          ...original,
          phase: final === "active" && !locked ? "done" : "restarting",
        });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.effect.prop(
  "the final sample leaves the backup lock alone for a completed marker",
  [Schema.Int.check(Schema.isBetween({ maximum: 72, minimum: 1 }))],
  ([age]) =>
    Effect.gen(function* noLock() {
      const result = yield* run(
        {
          age,
          busy: false,
          duration: 1,
          final: "active",
          hour: 12,
          phase: "done",
        },
        "restart"
      );

      expect(decodeMarker(result.immediate).phase).toBe("done");
      expect(result.sampleLocked).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.effect.prop(
  "the final sample cannot promote a service that stopped being active before lock acquisition",
  [Schema.Literals(["activating", "failed", "inactive"])],
  ([underLock]) =>
    Effect.gen(function* staleSample() {
      const result = yield* run(
        {
          age: 1,
          busy: false,
          duration: 1,
          final: "active",
          hour: 12,
          phase: "restarting",
          resume: true,
          state: "activating",
          underLock,
        },
        "restart"
      );

      expect(result.sampleLocked).toBe(true);
      expect(decodeMarker(result.marker)).toEqual(decodeMarker(result.seeded));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

const Cause = Schema.Array(
  Schema.Literals(["unit text", "restartOn fingerprints", "daemon reload"])
).check(Schema.isMinLength(1), Schema.isMaxLength(3));

it.live.prop(
  "a guarded restart records the unit and the causes the reconcile gave for it, in both its requested and completed events",
  {
    cause: Arbitrary.schema(Cause),
    unit: Arbitrary.schema(
      Schema.Literals(["cell.invalid.service", "store.invalid.service"])
    ),
  },
  ({ cause, unit }) =>
    Effect.gen(function* causeEvents() {
      const fs = yield* FileSystem.FileSystem;
      const local = yield* localExec;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const state = `${root}/state.json`;
      const events = `${root}/events.jsonl`;

      yield* fs.writeFileString(`${root}/systemctl`, fixture, { mode: 0o700 });

      yield* fs.writeFileString(
        state,
        JSON.stringify({ duration: 1, enter: 1000, exit: 0, id: "before" })
      );

      yield* fs.writeFileString(events, "");

      const shell = yield* guardedShell({
        exec: (argv) =>
          local.exec([
            "env",
            `PATH=${root}:/usr/bin:/bin`,
            `FIXTURE_STATE=${state}`,
            ...argv,
          ]),
        mkdir: () => Effect.void,
        purgeRoots: [],
        read: () => Effect.die("Unexpected file read"),
        remove: () => Effect.void,
        rmdir: () => Effect.void,
        stat: () => Effect.die("Unexpected file stat"),
        write: () => Effect.void,
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RAT_KING_SHIP_ATTEMPT: JSON.stringify({
                events,
                restart: {
                  backupUnit: "backup.invalid.service",
                  lock: `${root}/restart.lock`,
                  marker: `${root}/marker.json`,
                  unit: "cell.invalid.service",
                  units: ["maintenance.invalid.service"],
                },
                sha: "a".repeat(40),
              }),
            })
          )
        )
      );

      yield* shell
        .exec(["systemctl", "--user", "restart", unit])
        .pipe(Effect.provideService(RestartCause, cause));

      const recorded = (yield* fs.readFileString(events))
        .split("\n")
        .filter((line) => line !== "")
        .map((line) =>
          Schema.decodeUnknownSync(Schema.fromJsonString(RestartEvent))(line)
        );

      expect(recorded.map(({ phase }) => phase)).toEqual([
        "requested",
        "completed",
      ]);

      for (const event of recorded) {
        expect(event.unit).toBe(unit);
        expect(event.cause).toBe(cause.join(", "));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);
