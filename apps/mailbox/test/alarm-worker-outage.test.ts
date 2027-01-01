// @effect-diagnostics asyncFunction:off -- Vitest loads the file counter before any import can copy node:fs.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Console, Effect, FileSystem, Layer, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import {
  alarmReadings,
  alarmWorker,
} from "../../../stacks/nest/alarm-command.ts";
import {
  readAlarmHeartbeat,
  writeAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import { saveAlarmJournal } from "../../../stacks/nest/alarm-journal.ts";
import {
  checkMailboxFeed,
  lastMailboxFeed,
  resumeGap,
  trafficOutbox,
} from "../../../stacks/nest/alarm-letter-collector.ts";
import { feedLines } from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  prepareAlarmDeliveries,
  withAlarmMailTransport,
} from "../../../stacks/nest/alarm-mail.ts";
import { emptyJournal, recipientNames } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const { fileCalls, filesIdle } = await vi.hoisted(
  async () => await import("./file-calls.ts")
);

const START = Date.parse("2026-01-01T00:00:00.000Z");

it.effect.prop(
  "The worker saves a stopped-reader warning and keeps its status after acknowledgement until a local operator requests a restart",
  {
    base: StageConfig,
    reason: Schema.Literals(["generation", "future"]),
    ship: ShipSettings,
  },
  ({ base, ship, reason }) =>
    Effect.gen(function* stopped() {
      yield* TestClock.setTime(START);
      let mode = "gap";
      const window = { discardedThrough: 10, generation: "legacy", high: 10 };

      const origin = yield* localServer((request, response) => {
        const traffic =
          new URL(request.url ?? "/", "http://fixture.invalid").pathname ===
          Traffic.Method.path;

        if (!traffic || mode === "down") {
          response.writeHead(503);
          response.end();

          return;
        }

        response.writeHead(mode === "gap" ? 410 : 200, {
          "content-type": "application/json",
        });
        response.end(
          JSON.stringify(
            mode === "gap"
              ? { error: "TrafficGap", reason, window }
              : { cursor: "10", events: [], window }
          )
        );
      });

      const {
        config: stage,
        state,
        systemd,
      } = yield* alarmStage(base, ship, origin, ["desk-0"]);

      const config = {
        ...stage,
        alarm: {
          ...stage.alarm,
          mailboxFeed: true as const,
          owners: { "readers.traffic-gap": "desk-0" },
        },
      };

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );
      yield* Effect.gen(function* pass() {
        yield* alarmWorker(
          config,
          Effect.fail(new FleetError({ reason: "fixture" })),
          Effect.succeed(null)
        ).pipe(Effect.provide(systemd), Effect.forkScoped);

        for (let second = 0; second < 90; second += 1) {
          if (
            (yield* readAlarmHeartbeat(state)) !== undefined &&
            (yield* trafficOutbox(config).load).pending.length > 0
          ) {
            break;
          }

          yield* TestClock.adjust(1000);
          yield* filesIdle;
        }
      }).pipe(Effect.scoped);
      const out = yield* trafficOutbox(config).load;
      expect(out.pending.map((d) => d.key)).toEqual(["readers.traffic-gap"]);
      const [id] = out.trafficNotices ?? [];

      if (id === undefined) {
        return yield* new FleetError({ reason: "Missing gap warning" });
      }

      const digest = lastMailboxFeed(config).pipe(
        Effect.map(({ mailboxFeed }) =>
          feedLines(mailboxFeed ?? null, START).join(" ")
        )
      );

      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${state}/traffic-gaps.json.ack-${id}`,
        "wrong"
      );
      expect(yield* digest).toContain("Recorded");
      const path = `${state}/stage.json`;
      yield* fs.writeFileString(
        path,
        JSON.stringify({
          runtime: {
            ...config.runtime,
            RAT_KING_OFFLINE_PLAN: false,
            RAT_KING_SECRET_SOURCE: "agent-secrets",
          },
        })
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const command = (action: string) =>
        spawner.exitCode(
          ChildProcess.make(
            process.execPath,
            ["stacks/nest/cli.ts", action, id],
            {
              env: {
                HOME: state,
                RAT_KING_SECRET_SOURCE: "agent-secrets",
                RAT_KING_STAGE_CONFIG: path,
              },
              extendEnv: false,
            }
          )
        );

      expect(Number(yield* command("alarm-ack-gap"))).toBe(0);
      expect(yield* digest).not.toContain("Recorded");
      expect(yield* digest).toContain("stopped");
      expect(yield* digest).not.toContain("catching up");

      const check = checkMailboxFeed(config).pipe(
        withAlarmMailTransport,
        Effect.provide(secretStoreLayer({}).pipe(Layer.provideMerge(systemd)))
      );

      yield* resumeGap(config, []);
      yield* resumeGap(config, ["1-1"]).pipe(Effect.flip);
      expect(yield* fs.exists(`${state}/traffic-gaps.json.resume-${id}`)).toBe(
        false
      );
      yield* TestClock.adjust("16 minutes");
      expect(yield* digest).toContain("stopped");
      expect(yield* digest).toContain("may not be checked");
      expect(yield* digest).not.toContain("catching up");
      expect(Number(yield* command("alarm-resume-gap"))).toBe(0);
      yield* resumeGap(config, [id]).pipe(Effect.flip);
      mode = "down";
      expect((yield* check).mailboxFeed?.gaps?.[0]?.id).toBe(id);
      mode = "live";
      expect((yield* check).mailboxFeed?.gaps?.[0]).toMatchObject({
        restart: { after: 10 },
        resume: { by: `uid:${process.getuid?.()}`, id },
      });

      return true;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.effect.prop(
  "the running alarm worker records a cycle spent on a hung mailbox as an outage, never as a failed cycle, and alone moves the mailbox feed check on",
  {
    base: StageConfig,
    feed: Schema.Boolean,
    previous: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    recipients: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 8 })),
    ship: ShipSettings,
  },
  ({ base, feed, previous, recipients, ship }) =>
    Effect.gen(function* hungMailbox() {
      yield* TestClock.setTime(START);

      let requests = 0;

      const origin = yield* localServer((request, response) => {
        requests += 1;

        const url = new URL(request.url ?? "/", "http://fixture.invalid");

        if (feed && url.pathname === Traffic.Method.path) {
          const start = (url.searchParams.get("cursor") ?? "0") === "0";

          response.writeHead(start ? 200 : 400, {
            "content-type": "application/json",
          });
          response.end(
            JSON.stringify(
              start
                ? {
                    cursor: "0",
                    events: [],
                    window: {
                      discardedThrough: 0,
                      generation: "legacy",
                      high: 0,
                    },
                  }
                : { error: "InvalidCursor" }
            )
          );
        }
      });

      const names = Array.from(
        { length: recipients },
        (_, index) => `desk-${index}`
      );

      const {
        config: stage,
        state,
        systemd,
      } = yield* alarmStage(base, ship, origin, names);

      const config = {
        ...stage,
        alarm: { ...stage.alarm, mailboxFeed: true as const },
      };

      const pending = yield* prepareAlarmDeliveries(
        config,
        "digest.fail",
        names,
        "Measurements unavailable: liveness",
        false
      ).pipe(
        withAlarmMailTransport,
        Effect.provide(secretStoreLayer({}).pipe(Layer.provideMerge(systemd)))
      );

      expect(fileCalls()).toBeGreaterThan(0);

      yield* saveAlarmJournal(state, { ...emptyJournal, pending });
      yield* writeAlarmHeartbeat(state, {
        at: START - 60_000,
        consecutiveFailures: previous,
        outcome: "Alarm step facts.collect failed (FleetError)",
      });

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );

      const logged: string[] = [];

      const worker = yield* alarmWorker(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(
        Effect.provide(systemd),
        Effect.provideService(Console.Console, {
          ...console,
          info: (line: string) => {
            logged.push(line);
          },
        }),
        Effect.forkScoped
      );

      const recorded = readAlarmHeartbeat(state).pipe(
        Effect.map((heartbeat) => (heartbeat?.at ?? 0) >= START)
      );

      for (let second = 0; second < 90; second += 1) {
        if (yield* recorded) {
          break;
        }

        yield* TestClock.adjust(1000);
        yield* filesIdle;
      }

      expect(worker.pollUnsafe()).toBeUndefined();
      expect(logged).toContain(
        JSON.stringify({
          alarm: "recipients",
          names: recipientNames(config.alarm),
        })
      );
      expect(requests).toBeGreaterThan(1);
      expect(yield* readAlarmHeartbeat(state)).toMatchObject({
        consecutiveFailures: 0,
        outcome: "Alarm notifications unavailable",
      });

      const fs = yield* FileSystem.FileSystem;
      const file = `${state}/mailbox-feed.json`;
      expect(yield* fs.exists(file)).toBe(feed);

      const saved = fs.readFileString(file).pipe(Effect.option);
      const before = yield* saved;

      const readings = yield* alarmReadings(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(Effect.provide(systemd));

      expect(readings["letters.skipped"]?.status).toBe(feed ? "ok" : "unknown");
      expect(yield* saved).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);
