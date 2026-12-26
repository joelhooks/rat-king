import { it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Schema, Sink, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { collectReaderHeartbeats } from "../../../stacks/nest/alarm-collector.ts";
import { collectInstanceHealth } from "../../../stacks/nest/alarm-instances.ts";
import {
  abandonedMailLines,
  busyMailLines,
  mailReadings,
  needsTurnHealth,
  quietMailNames,
  recentlyExisted,
  rememberMailTargets,
  strandedMailLines,
  strandedReading,
} from "../../../stacks/nest/alarm-stranded.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import type { ReaderHeartbeat } from "../../ratking-client/src/reader-health.ts";
import {
  day,
  epoch,
  integer,
  minute,
  positive,
} from "./nest-rule-generators.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const beat = (name: string, now: number): typeof ReaderHeartbeat.Encoded => ({
  lastConsumeOk: null,
  lastError: null,
  leaseHeldSince: null,
  name,
  pid: 123,
  startedAt: iso(now),
  state: "Live",
  updatedAt: iso(now),
});

const beatRow = (data: typeof ReaderHeartbeat.Encoded, alive = true) => ({
  alive,
  kind: "beat",
  text: JSON.stringify(data),
});

const collect = (frames: readonly unknown[], code = 0) => {
  const stdout = Stream.succeed(
    new TextEncoder().encode(
      frames.map((frame) => JSON.stringify(frame)).join("\n")
    )
  );

  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        all: stdout,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        pid: ChildProcessSpawner.ProcessId(1),
        stderr: Stream.empty,
        stdin: Sink.drain,
        stdout,
        unref: Effect.succeed(Effect.void),
      })
    )
  );

  return collectReaderHeartbeats({
    dir: "/fixture/beats",
    host: "fixture-host",
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ readFileString: () => Effect.succeed("") })
    )
  );
};

it.effect.prop(
  "collector clamps future progress to the probe clock",
  [epoch, positive],
  ([now, lead]) =>
    Effect.gen(function* futureProgress() {
      const result = yield* collect([
        { kind: "now", now },
        beatRow({
          ...beat("fixture-reader", now),
          leaseUntil: iso(now + lead),
        }),
      ]);

      expect(result.targets).toMatchObject([{ lastProgressAt: now }]);
    })
);

it.effect.prop(
  "collector uses the latest available progress not the first timestamp",
  [epoch, positive, positive],
  ([now, gap, delta]) =>
    Effect.gen(function* latestProgress() {
      const result = yield* collect([
        { kind: "now", now },
        beatRow({
          ...beat("fixture-reader", now),
          lastConsumeOk: iso(now - gap - delta),
          leaseHeldSince: iso(now - gap),
        }),
      ]);

      expect(result.targets).toMatchObject([{ lastProgressAt: now - gap }]);
    })
);

it.effect.prop(
  "a heartbeat with no progress does not gain progress from its write time",
  [epoch],
  ([now]) =>
    Effect.gen(function* absentProgress() {
      const { targets } = yield* collect([
        { kind: "now", now },
        beatRow(beat("fixture-reader", now)),
      ]);

      expect(targets).toEqual([
        {
          alive: true,
          host: "fixture-host",
          name: "fixture-reader",
          owner: null,
        },
      ]);
    })
);

it.effect.prop(
  "malformed inner beats do not hide other readers from a complete frame stream",
  [epoch, positive],
  ([now, id]) =>
    Effect.gen(function* innerFrame() {
      const name = `fixture-${id}`;

      const { targets } = yield* collect([
        { kind: "now", now },
        { alive: true, kind: "beat", text: `{broken-${id}` },
        beatRow(beat(name, now)),
      ]);

      expect(targets.map((target) => target.name)).toEqual([name]);
    })
);

it.effect.prop(
  "an unknown outer frame fails the measurement instead of certifying an incomplete directory",
  [epoch, positive],
  ([now, id]) =>
    Effect.gen(function* outerFrame() {
      const error = yield* Effect.flip(
        collect([{ kind: "now", now }, { kind: `unknown-${id}` }])
      );

      expect(error.reason).toBe("Reader heartbeats unavailable");
    })
);

it.effect.prop(
  "collector requires a probe clock even when a valid beat arrived",
  [epoch],
  ([now]) =>
    Effect.gen(function* missingClock() {
      const error = yield* Effect.flip(
        collect([beatRow(beat("fixture-reader", now))])
      );

      expect(error.reason).toBe("Reader heartbeats unavailable");
    })
);

it.effect.prop(
  "a failing producer cannot certify the frames it emitted before exiting",
  [epoch, integer(1, 125)],
  ([now, code]) =>
    Effect.gen(function* badExit() {
      const error = yield* Effect.flip(
        collect(
          [{ kind: "now", now }, beatRow(beat("fixture-reader", now))],
          code
        )
      );

      expect(error.reason).toBe("Reader heartbeats unavailable");
    })
);

it.effect.prop(
  "dead heartbeats remain targets but cannot count as live sightings",
  [epoch, positive],
  ([now, id]) =>
    Effect.gen(function* deadReader() {
      const name = `fixture-${id}`;

      const result = yield* collect([
        { kind: "now", now },
        beatRow(
          {
            ...beat(name, now),
            owner: "fixture-owner",
            session: `session-${id}`,
          },
          false
        ),
      ]);

      expect(result.seen).toEqual([]);
      expect(result.targets).toEqual([
        {
          alive: false,
          host: "fixture-host",
          name,
          owner: "fixture-owner",
          session: `session-${id}`,
        },
      ]);
    })
);

const instance = (name: string, page: boolean) => ({
  name,
  owner: "fixture-owner",
  page,
  versionUrl: `https://${name}.invalid/version`,
});

const http = (response: (url: string) => Response) =>
  HttpClient.make((request) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(request, response(request.url))
    )
  );

it.effect.prop(
  "a non-200 instance response is down even if its body identifies a build",
  [integer(201, 203), positive, Schema.Boolean],
  ([status, id, page]) =>
    Effect.gen(function* nonOkStatus() {
      const target = instance(`fixture-${id}`, page);

      const result = yield* collectInstanceHealth([target]).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http(() =>
            Response.json({ commit: "abc", version: "v1" }, { status })
          )
        )
      );

      expect(result).toEqual([
        {
          name: target.name,
          ...(page ? { page: true } : undefined),
          reason: `HTTP ${status}`,
          status: "down",
        },
      ]);
    })
);

it.effect.prop(
  "HTTP 200 is not healthy unless both build attributes are strings",
  [positive, Schema.Literals(["commit", "version"]), Schema.Boolean],
  ([id, field, page]) =>
    Effect.gen(function* invalidBuild() {
      const target = instance(`fixture-${id}`, page);

      const result = yield* collectInstanceHealth([target]).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http(() =>
            Response.json({ commit: "abc", version: "v1", [field]: id })
          )
        )
      );

      expect(result).toEqual([
        {
          name: target.name,
          ...(page ? { page: true } : undefined),
          reason: "invalid version response",
          status: "down",
        },
      ]);
    })
);

it.effect.prop(
  "one unhealthy instance does not poison the result for its healthy peers",
  [integer(2, 12), positive],
  ([total, id]) =>
    Effect.gen(function* isolatesFailures() {
      const index = id % total;

      const targets = Array.from({ length: total }, (_, offset) =>
        instance(`fixture-${offset}`, offset === index)
      );

      const result = yield* collectInstanceHealth(targets).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http((url) =>
            url === targets[index]?.versionUrl
              ? new Response(null, { status: 503 })
              : Response.json({ commit: `commit-${id}`, version: "v1" })
          )
        )
      );

      expect(result).toEqual(
        targets.map(({ name }, offset) =>
          offset === index
            ? { name, page: true, reason: "HTTP 503", status: "down" }
            : { name, status: "ok" }
        )
      );
    })
);

it.effect.prop(
  "an instance redirect is reported, not mistaken for a healthy version",
  [Schema.Literals([301, 302, 307, 308]), positive],
  ([status, id]) =>
    Effect.gen(function* redirect() {
      const target = instance(`fixture-${id}`, false);

      const result = yield* collectInstanceHealth([target]).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http(
            () =>
              new Response(null, {
                headers: { Location: "https://elsewhere.invalid/version" },
                status,
              })
          )
        )
      );

      expect(result).toEqual([
        { name: target.name, reason: `HTTP ${status}`, status: "down" },
      ]);
    })
);

const fourHours = 240 * minute;

const sighting = (
  now: number,
  age: number,
  overrides: Partial<typeof WakeSighting.Type> = {}
): typeof WakeSighting.Type => ({
  alive: true,
  health: {
    complete: true,
    lastAck: null,
    lease: {
      expiresAt: now + minute,
      generation: 1,
      holder: "fixture-session",
      pane: null,
    },
    oldestWake: { at: now - age, id: "fixture-id", sender: "fixture-sender" },
    quietUnacked: 0,
  },
  name: "fixture-reader",
  owner: "fixture-owner",
  retired: false,
  ...overrides,
});

it.prop(
  "recently seen dead readers cease to qualify exactly at 24 hours",
  [epoch],
  ([now]) => {
    const dead = { alive: false };
    expect(
      recentlyExisted(
        sighting(now, 0, { ...dead, lastProgressAt: now - day + 1 }),
        now
      )
    ).toBe(true);
    expect(
      recentlyExisted(
        sighting(now, 0, { ...dead, lastProgressAt: now - day }),
        now
      )
    ).toBe(false);
  }
);

it.prop(
  "future progress is not proof of a recently dead reader",
  [epoch, positive],
  ([now, offset]) => {
    expect(
      recentlyExisted(
        sighting(now, 0, { alive: false, lastProgressAt: now + offset }),
        now
      )
    ).toBe(false);
  }
);

it.prop(
  "a live heartbeat from a different holder is not proof of readership",
  [epoch, positive],
  ([now, id]) => {
    expect(
      recentlyExisted(sighting(now, 0, { session: `different-${id}` }), now)
    ).toBe(false);
  }
);

it.prop(
  "mail exactly four hours old does not trigger stranded warnings",
  [epoch, positive],
  ([now, delay]) => {
    const dead = { alive: false, lastProgressAt: now - delay };
    expect(strandedReading(sighting(now, fourHours, dead), now)).toEqual({
      status: "ok",
    });
    expect(
      strandedReading(sighting(now, fourHours + 1, dead), now)
    ).toMatchObject({ severity: "warn", status: "firing" });
  }
);

it.prop(
  "retired readers never warn even with old mail and recent progress",
  [epoch, positive],
  ([now, delay]) => {
    const item = sighting(now, fourHours + delay, {
      alive: false,
      lastProgressAt: now,
      retired: true,
    });

    expect(strandedReading(item, now)).toEqual({ status: "ok" });
    expect(quietMailNames({ readers: null, wakes: [item] }, now)).toEqual(
      new Set([item.name])
    );
  }
);

it.prop(
  "unknown retirement status suppresses a page but stays in the abandoned digest",
  [epoch, positive],
  ([now, delay]) => {
    const item = sighting(now, fourHours + delay, { retired: null });
    expect(strandedReading(item, now)).toEqual({ status: "unknown" });
    expect(abandonedMailLines([item], now)).toEqual([
      "abandoned mailboxes: 1 (oldest 4h)",
    ]);
  }
);

it.prop(
  "a known empty post-ack queue overrides historical waiting mail",
  [epoch, positive],
  ([now, delay]) => {
    const item = sighting(now, fourHours + delay, {
      alive: false,
      lastProgressAt: now,
    });

    if (item.health === null) {
      throw new Error("missing fixture health");
    }

    const acked = {
      ...item,
      health: { ...item.health, oldestWakeSinceAck: null },
    };

    expect(strandedReading(acked, now)).toEqual({ status: "ok" });
  }
);

it.prop(
  "the live reader turn lookup starts only after the mail age threshold",
  [epoch, positive],
  ([now, delay]) => {
    expect(
      needsTurnHealth(
        sighting(now, fourHours, { session: "fixture-session" }),
        now
      )
    ).toBe(false);
    expect(
      needsTurnHealth(
        sighting(now, fourHours + delay, { session: "fixture-session" }),
        now
      )
    ).toBe(true);
  }
);

it.prop(
  "active readers with pending mail belong to busy digest, not stranded digest",
  [epoch, positive],
  ([now, delay]) => {
    const item = sighting(now, fourHours + delay, { lastTurnAt: now });
    expect(busyMailLines([item], now)).toEqual([
      `${item.name}: mail waiting ${Math.floor((fourHours + delay) / minute)}m on a live reader (digest only)`,
    ]);
    expect(strandedMailLines([item], now)).toEqual([]);
  }
);

it.prop(
  "inventory remembers targets when the observed mailbox is empty but incomplete",
  [epoch, positive],
  ([now, id]) => {
    const name = `fixture-${id}`;
    const reading = sighting(now, 0, { name, owner: "new-owner" });

    if (reading.health === null) {
      throw new Error("missing fixture health");
    }

    const empty = {
      ...reading,
      health: { ...reading.health, oldestWake: null },
    };

    expect(
      rememberMailTargets([{ name, owner: "old-owner" }], [empty])
    ).toEqual([]);
    expect(
      rememberMailTargets(
        [{ name, owner: "old-owner" }],
        [{ ...empty, health: { ...empty.health, complete: false } }]
      )
    ).toEqual([{ name, owner: "new-owner" }]);
  }
);

it.prop(
  "only configured readers get an absence reading among observed mailboxes",
  [epoch, positive, Schema.Boolean],
  ([now, id, configured]) => {
    const name = `fixture-${id}`;

    const item = sighting(now, 0, {
      name,
      ...(configured ? { configured: true } : undefined),
    });

    const readings = mailReadings({ readers: null, wakes: [item] }, now);
    expect(Object.hasOwn(readings, `reader.absent/${name}`)).toBe(configured);
    expect(readings[`mail.stranded/${name}`]).toEqual({ status: "ok" });
  }
);
