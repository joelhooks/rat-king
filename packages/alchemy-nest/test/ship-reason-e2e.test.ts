import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Ref, Schema } from "effect";
import { expect } from "vitest";

import { recordMemory } from "../../../stacks/nest/memory-transition.ts";
import { observeAttempt } from "../../../stacks/nest/ship-attempt.ts";
import { ShipReceipt } from "../../../stacks/nest/ship-config.ts";
import type { ShipAttempt } from "../../../stacks/nest/ship-config.ts";
import { shipResultNotice } from "../../../stacks/nest/ship-notice.ts";
import { recordReceipt } from "../../../stacks/nest/ship-prune.ts";
import { appendRestartEvent } from "../../../stacks/nest/ship-restart.ts";

const sha = "b".repeat(40);

const reason =
  "celld restarted; rat-king-seaweedfs.service: unit text; requested, not observed: rat-king-storage-grow.service: restartOn fingerprints";

it.live(
  "an attributed restart reaches the persisted receipt line and the ship notice with the same reason",
  () =>
    Effect.gen(function* endToEnd() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const events = `${root}/restart-events.jsonl`;
      const receipts = `${root}/ship-receipts.jsonl`;
      const releases = `${root}/releases`;

      yield* fs.makeDirectory(releases);
      yield* fs.writeFileString(events, "");

      const attempt: typeof ShipAttempt.Type = {
        events,
        restart: {
          lock: `${root}/restart.lock`,
          marker: `${root}/marker.json`,
          unit: "rat-king-celld.service",
          units: ["rat-king-storage-retention.service"],
        },
        sha,
      };

      for (const [unit, cause, restarted] of [
        ["rat-king-seaweedfs.service", "unit text", true],
        ["rat-king-storage-grow.service", "restartOn fingerprints", false],
      ] as const) {
        yield* appendRestartEvent(attempt, {
          cause,
          durationSeconds: 0,
          phase: "requested",
          restarted: null,
          unit,
        });
        yield* appendRestartEvent(attempt, {
          cause,
          durationSeconds: restarted ? 7 : 0,
          phase: "completed",
          restarted,
          unit,
        });
      }

      yield* appendRestartEvent(attempt, {
        durationSeconds: 0,
        observation: { durationSeconds: 7, restarted: true },
        phase: "completed",
        restarted: null,
      });

      const memory = {
        expectedRestarts: { celld: true, seaweedfs: false },
        state: "applied" as const,
      };

      yield* recordMemory(events, memory);

      const verdict = yield* observeAttempt(events, {
        code: 0,
        stderrTail: undefined,
      });

      const receipt = { ...verdict, end: 2, sha, start: 1 };

      yield* recordReceipt(
        { keepReleases: 2, receipts, releases },
        yield* Ref.make({ attempt: "attempt-zzzzzz", sha }),
        yield* Ref.make<ReadonlySet<string>>(new Set())
      )(receipt);

      const line = (yield* fs.readFileString(receipts))
        .split("\n")
        .find((text) => text !== "");

      const persisted = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(ShipReceipt)
      )(line ?? "");

      expect(persisted.memory).toEqual(memory);
      expect(persisted.restartReason).toBe(reason);
      expect(shipResultNotice(persisted)).toContain(`(${reason})`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
