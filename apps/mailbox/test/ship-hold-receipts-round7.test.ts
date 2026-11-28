import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { ShipReceipt } from "../../../stacks/nest/ship-config.ts";
import { recordHeldReceipts } from "../../../stacks/nest/ship-hold-receipts.ts";

const tick = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const hash = "a".repeat(40);

const loadReceipt = (path: string) =>
  Effect.gen(function* readReceipt() {
    const fs = yield* FileSystem.FileSystem;

    return yield* Schema.decodeEffect(Schema.fromJsonString(ShipReceipt))(
      yield* fs.readFileString(path)
    );
  });

it.effect.prop(
  "an unchanged hold retains the original observation time while a changed hold starts a new one",
  [tick, tick],
  ([start, step]) =>
    Effect.gen(function* holdTimes() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const path = `${dir}/receipts`;
      const holds = new Map([[hash, "First hold"]]);
      yield* recordHeldReceipts(path, holds, start);
      yield* recordHeldReceipts(path, holds, start + step);
      expect(yield* loadReceipt(path)).toMatchObject({ end: start, start });
      const changedAt = start + 2 * step;
      holds.set(hash, "Changed hold");
      yield* recordHeldReceipts(path, holds, changedAt);
      expect(yield* loadReceipt(path)).toMatchObject({
        end: changedAt,
        hold: "Changed hold",
        start: changedAt,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a global hold does not create a candidate receipt log when there have been no candidate decisions",
  [tick],
  ([now]) =>
    Effect.gen(function* noCandidateFile() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const path = `${root}/receipts`;
      yield* recordHeldReceipts(
        path,
        new Map([["global", "No pinned candidates"]]),
        now
      );
      expect(yield* fs.exists(path)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "compacting hold receipts preserves unrecognized historical evidence byte for byte",
  [tick, Schema.String],
  ([now, detail]) =>
    Effect.gen(function* preserveUnknown() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const path = `${root}/receipts`;
      const historical = ` ${JSON.stringify({ detail, result: "legacy" })} \n`;
      yield* fs.writeFileString(path, historical);
      yield* recordHeldReceipts(path, new Map([[hash, "Current hold"]]), now);
      expect((yield* fs.readFileString(path)).startsWith(historical)).toBe(
        true
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);
