import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { forEach } from "effect/Effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  readReceipts,
  recordReceipt,
  retention,
  scanReceipts,
} from "../src/receipt-ledger.ts";
import type { ReceiptRow } from "../src/receipt-ledger.ts";

const row = (index: number): ReceiptRow => ({
  acceptedAt: 1000 + index,
  ackedAt: "unknown",
  from: "sender",
  id: `message-${1000 + index}`,
  recipientGeneration: "unknown",
  senderSession: "example-session",
  seq: 1000 + index,
  to: "recipient",
});

const query = { from: "sender" };

it.live.prop(
  "an abandoned writer lock and a recovery burst never drop admissions",
  [Schema.Boolean],
  ([replay]) =>
    Effect.gen(function* burst() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${state}/receipts/ledger.lock`, {
        recursive: true,
      });

      const rows = Array.from({ length: 256 }, (_, index) => row(index));

      const recorded = yield* forEach(
        rows,
        (receipt) => recordReceipt(state, receipt, replay ? 0 : undefined),
        { concurrency: "unbounded" }
      );

      expect(recorded.every(Boolean)).toBe(true);
      const snapshot = yield* scanReceipts(state, query);
      expect(snapshot.receipts.toSorted((a, b) => a.seq - b.seq)).toEqual(rows);
      expect(snapshot.skipped).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.live.prop(
  "one capped append per row; short writes count as torn, replay syncs a duplicate without appending",
  [Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 1 }))],
  ([cut]) =>
    Effect.gen(function* partial() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const writes: number[] = [];
      let syncs = 0;

      const disk: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          fs.open(file, options).pipe(
            Effect.map((handle) => {
              if (!file.endsWith(".jsonl")) {
                return handle;
              }

              const write = handle.write.bind(handle);
              const { sync } = handle;

              return {
                ...handle,
                readAlloc: handle.readAlloc.bind(handle),
                stat: handle.stat,
                sync: sync.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      syncs += 1;
                    })
                  )
                ),
                write: (bytes: Uint8Array) => {
                  expect(options?.flag).toBe("a+");
                  writes.push(bytes.length);

                  if (writes.length === 1) {
                    return write(bytes.subarray(0, cut));
                  }

                  return fs
                    .writeFile(file, bytes.subarray(0, cut), { flag: "a" })
                    .pipe(Effect.andThen(write(bytes)));
                },
              };
            })
          ),
      };

      const record = (receipt: ReceiptRow, queuedAt?: number) =>
        recordReceipt(state, receipt, queuedAt).pipe(
          Effect.provideService(FileSystem.FileSystem, disk)
        );

      expect(yield* record(row(1))).toBe(false);
      expect(writes).toHaveLength(1);
      expect(yield* record(row(2))).toBe(true);
      expect(syncs).toBe(1);
      expect(yield* record(row(2), 0)).toBe(true);
      expect(syncs).toBe(2);
      expect(
        yield* record({ ...row(3), senderSession: "x".repeat(4096) })
      ).toBe(false);
      expect(writes).toHaveLength(2);
      expect(yield* scanReceipts(state, query)).toEqual({
        receipts: [row(2)],
        skipped: 2,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, timeout: 30_000 }
);

it.live.prop(
  "concurrent writers rotate whole private segments, retaining the newest bounded suffix",
  [Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 2 }))],
  ([batch]) =>
    Effect.gen(function* rotate() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const directory = `${state}/receipts`;
      yield* fs.makeDirectory(directory);
      yield* fs.chmod(directory, 0o755);

      const size = new TextEncoder().encode(
        `\t${JSON.stringify(row(0))}\n`
      ).length;

      const limits = { ...retention, segmentBytes: size * batch, segments: 3 };

      for (let n = 0; n < 6; n += 1) {
        const rows = Array.from({ length: batch }, (_, i) =>
          row(n * batch + i)
        );

        yield* forEach(
          rows,
          (receipt) => recordReceipt(state, receipt, undefined, limits),
          { concurrency: 4 }
        );
      }

      const files = yield* fs.readDirectory(directory);
      expect(files).toHaveLength(limits.segments);
      expect((yield* fs.stat(directory)).mode % 0o1000).toBe(0o700);

      for (const file of files) {
        const info = yield* fs.stat(`${directory}/${file}`);
        expect(Number(info.size)).toBe(limits.segmentBytes);
        expect(info.mode % 0o1000).toBe(0o600);
      }

      const result = yield* readReceipts(
        state,
        { ...query, since: row(4 * batch).acceptedAt },
        limits
      );

      expect(result.toSorted((a, b) => a.seq - b.seq)).toEqual(
        Array.from({ length: batch * 2 }, (_, i) => row(4 * batch + i))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 30_000 }
);

it.effect.prop(
  "an interrupted final line never hides the next admission, and expired segments disappear on read",
  [Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }))],
  ([cut]) =>
    Effect.gen(function* torn() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const directory = `${state}/receipts`;
      yield* recordReceipt(state, row(1));
      const [file] = yield* fs.readDirectory(directory);
      yield* fs.writeFileString(
        `${directory}/${file}`,
        JSON.stringify(row(2)).slice(0, cut),
        { flag: "a" }
      );
      expect(yield* readReceipts(state, query)).toEqual([row(1)]);
      yield* recordReceipt(state, row(3));
      expect(yield* readReceipts(state, query)).toEqual([row(1), row(3)]);
      yield* TestClock.adjust("1 day");
      yield* recordReceipt(state, row(4));
      yield* TestClock.adjust(`${retention.days - 1} days`);
      expect(yield* readReceipts(state, query)).toEqual([row(4)]);
      expect(yield* fs.readDirectory(directory)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
