import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { SliceSource, Store } from "../src/contract.ts";
import type { MemoryRecordValue } from "../src/contract.ts";
import { search } from "../src/recall.ts";
import { claim } from "./fixtures.ts";

const day = 86_400_000;

const now = 20 * day;

const delta = Schema.Int.check(Schema.isBetween({ maximum: day, minimum: 1 }));

const record = (
  id: string,
  overrides: Partial<MemoryRecordValue> = {}
): MemoryRecordValue => ({
  cites: [{ chunk_id: "fixture", end: 1, sha256: "a".repeat(64), start: 0 }],
  claim: claim(1),
  id,
  invalid_at: null,
  reobserved: [{ at: 0, conversation: "fixture" }],
  stability_days: 1,
  subject: {},
  uses: [],
  valid_from: 0,
  ...overrides,
});

const recall = (records: readonly MemoryRecordValue[]) =>
  search({ project: "orchid", text: "fixture" }).pipe(
    Effect.provideService(
      Store,
      Store.of({
        commit: () => Effect.die("Unexpected commit"),
        cursor: () => Effect.die("Unexpected cursor"),
        defects: () => Effect.die("Unexpected defects"),
        finish: () => Effect.die("Unexpected finish"),
        fired: () => Effect.die("Unexpected fired"),
        markFired: () => Effect.die("Unexpected mark"),
        owed: () => Effect.die("Unexpected owed"),
        search: () => Effect.succeed(records),
        start: () => Effect.die("Unexpected start"),
        use: () => Effect.die("Search must not log use"),
      })
    ),
    Effect.provideService(
      SliceSource,
      SliceSource.of({
        defectCount: () => Effect.die("Unexpected defect count"),
        page: () => Effect.die("Unexpected page"),
        quote: () => Effect.succeed(null),
        read: () => Effect.die("Unexpected read"),
      })
    )
  );

it.effect.prop(
  "within the same priority, a project match outranks fleet fallback even with more recent use elsewhere",
  [delta],
  ([n]) =>
    Effect.gen(function* projectPriority() {
      yield* TestClock.setTime(now);

      const remote = record("remote", {
        claim: { ...claim(1), project: "fern" },
        uses: [{ at: now - n, id: "recent" }],
        valid_from: now - n,
      });

      expect(
        (yield* recall([remote, record("local")])).map((hit) => hit.record.id)
      ).toEqual(["local", "remote"]);
    })
);

it.effect.prop(
  "recent use ranks before an older use even when the older-used record is newer",
  [delta],
  ([n]) =>
    Effect.gen(function* decayedUse() {
      yield* TestClock.setTime(now);

      const oldUse = record("older-use", {
        uses: [{ at: now - day - n, id: "old" }],
        valid_from: n,
      });

      const newUse = record("newer-use", {
        uses: [{ at: now - n, id: "new" }],
      });

      expect(
        (yield* recall([oldUse, newUse])).map((hit) => hit.record.id)
      ).toEqual(["newer-use", "older-use"]);
    })
);

it.effect.prop(
  "equally salient results put newer evidence first without reporting negative age for clock skew",
  [delta],
  ([n]) =>
    Effect.gen(function* clockSkew() {
      yield* TestClock.setTime(now);

      const hits = yield* recall([
        record("earlier", { valid_from: now - n }),
        record("ahead", { valid_from: now + n }),
      ]);

      expect(hits.map((hit) => [hit.record.id, hit.age_ms])).toEqual([
        ["ahead", 0],
        ["earlier", n],
      ]);
    })
);
