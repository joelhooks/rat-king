import { it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { testLayer } from "../../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../../packages/alchemy-nest/src/host-shell.ts";
import { RestartEvent } from "../../../stacks/nest/ship-config.ts";
import {
  guardRestartPlan,
  observeShipDeploy,
} from "../../../stacks/nest/ship-restart.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 800, minimum: 1 }));

const output = (code: number, stdout = "") => ({ code, stderr: "", stdout });

const port = (exec: Interface["exec"]): Interface => ({
  exec,
  mkdir: () => Effect.die("unexpected mkdir"),
  purgeRoots: [],
  read: () => Effect.die("unexpected read"),
  remove: () => Effect.die("unexpected remove"),
  rmdir: () => Effect.die("unexpected rmdir"),
  stat: () => Effect.die("unexpected stat"),
  write: () => Effect.die("unexpected write"),
});

const evidence = (i: number) => ({
  events: `/fixture/events-${i}.jsonl`,
  restart: {
    backupUnit: "backup.invalid.service",
    lock: "/fixture/lock",
    marker: "/fixture/marker",
    unit: "cell.invalid.service",
    units: ["maintenance.invalid.service"],
  },
  sha: "a".repeat(40),
});

const Config = (i: number, configured: boolean) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(
      configured ? { RAT_KING_SHIP_ATTEMPT: JSON.stringify(evidence(i)) } : {}
    )
  );

const withJournal = (before = "") => {
  const writes: { body: string; path: string }[] = [];

  return {
    fs: FileSystem.makeNoop({
      readFileString: () => Effect.succeed(before),
      writeFileString: (path, body) =>
        Effect.sync(() => {
          writes.push({ body, path });
        }),
    }),
    writes,
  };
};

const event = Schema.decodeUnknownSync(Schema.fromJsonString(RestartEvent));

it.effect.prop(
  "a non-restarting plan does not probe even when attempt evidence is configured",
  [n],
  ([i]) =>
    Effect.gen(function* noProbe() {
      yield* guardRestartPlan(
        port(() => Effect.die("unexpected lifecycle probe")),
        false
      ).pipe(
        Effect.provide(Config(i, true)),
        Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({}))
      );
    })
);

it.effect.prop(
  "a restart plan outside an attempt does not probe a host",
  [n],
  ([i]) =>
    Effect.gen(function* noAttempt() {
      yield* guardRestartPlan(
        port(() => Effect.die("unexpected lifecycle probe")),
        true
      ).pipe(
        Effect.provide(Config(i, false)),
        Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({}))
      );
    })
);

it.effect.prop(
  "a defer reply preserves its retry instant and supplied cause in one journal event",
  [n],
  ([i]) =>
    Effect.gen(function* deferralEvidence() {
      const { fs, writes } = withJournal();
      const reply = { reason: `fixture wait ${i}`, retryAt: 1000 + i };

      const shell = port(() =>
        Effect.succeed(output(75, JSON.stringify(reply)))
      );

      const failure = yield* guardRestartPlan(shell, true).pipe(
        Effect.provide(Config(i, true)),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip
      );

      expect(failure).toMatchObject({ reason: reply.reason });
      expect(writes).toHaveLength(1);
      expect(writes[0]?.path).toBe(evidence(i).events);
      expect(event(writes[0]?.body)).toEqual({
        durationSeconds: 0,
        phase: "deferred",
        restarted: false,
        ...reply,
      });
    })
);

it.effect.prop(
  "a defer reply without a cause still records a deadline without inventing a cause",
  [n],
  ([i]) =>
    Effect.gen(function* deferralWithoutReason() {
      const { fs, writes } = withJournal();

      const shell = port(() =>
        Effect.succeed(output(75, JSON.stringify({ retryAt: i })))
      );

      const failure = yield* guardRestartPlan(shell, true).pipe(
        Effect.provide(Config(i, true)),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip
      );

      expect(failure).toMatchObject({
        reason: "Restart policy excludes this attempt",
      });
      expect(event(writes[0]?.body)).toEqual({
        durationSeconds: 0,
        phase: "deferred",
        restarted: false,
        retryAt: i,
      });
    })
);

it.effect.prop(
  "a malformed defer reply cannot manufacture a retry event",
  [n],
  ([i]) =>
    Effect.gen(function* invalidDeferral() {
      const { fs, writes } = withJournal();

      const shell = port(() =>
        Effect.succeed(output(75, JSON.stringify({ retryAt: String(i) })))
      );

      const failure = yield* guardRestartPlan(shell, true).pipe(
        Effect.provide(Config(i, true)),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip
      );

      expect(failure).toMatchObject({
        reason: "Invalid restart deferral response",
      });
      expect(writes).toEqual([]);
    })
);

it.effect.prop(
  "only the policy exit code is a deferral; operational probe failures do not produce retry evidence",
  [n, Schema.Literals([1, 74, 76, 127])],
  ([i, code]) =>
    Effect.gen(function* probeFailed() {
      const { fs, writes } = withJournal();

      const shell = port(() =>
        Effect.succeed(output(code, JSON.stringify({ retryAt: i })))
      );

      const failure = yield* guardRestartPlan(shell, true).pipe(
        Effect.provide(Config(i, true)),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip
      );

      expect(failure).toMatchObject({
        reason: "Restart guard could not establish maintenance state",
      });
      expect(writes).toEqual([]);
    })
);

it.effect.prop(
  "observed deploy returns the primary deployment result and samples both sides even when it fails",
  [n, Schema.Boolean],
  ([i, failed]) =>
    Effect.gen(function* observedAttempt() {
      let probes = 0;

      const shell = port(() =>
        Effect.sync(() => {
          probes += 1;

          return output(
            0,
            JSON.stringify({
              active: true,
              enteredMicros: 1000 + i,
              exitedMicros: 0,
              pid: i,
            })
          );
        })
      );

      const { fs, writes } = withJournal();

      const deployment = Effect.sync(() => {
        expect(probes).toBe(1);
      }).pipe(
        Effect.andThen(failed ? Effect.fail(`fixture-${i}`) : Effect.succeed(i))
      );

      const result = yield* observeShipDeploy(true)(deployment).pipe(
        Effect.provide(Layer.merge(Config(i, true), testLayer(shell))),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.result
      );

      expect(result).toEqual(
        failed ? Result.fail(`fixture-${i}`) : Result.succeed(i)
      );
      expect(probes).toBe(2);
      expect(event(writes[0]?.body).observation).toEqual({
        durationSeconds: 0,
        restarted: false,
      });
    })
);
