import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  defaultPreferences,
  defaultStatus,
} from "../../mailbox-client/src/attention.ts";
import { attentionReader, filterRules } from "../src/attention.ts";

const ids = Schema.Array(
  Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 0 }))
).check(Schema.isMinLength(2), Schema.isMaxLength(12));

it.effect.prop(
  "filter adds and removes run in parallel and every one lands",
  [ids, Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 0 }))],
  ([raw, removeCount]) =>
    Effect.gen(function* raceProof() {
      const unique = [...new Set(raw.map((n) => `r${String(n)}`))];
      const removed = unique.slice(0, Math.min(removeCount, unique.length - 1));
      let prefs = defaultPreferences();

      const reader = yield* attentionReader(
        true,
        Effect.succeed({
          getPreferences: () => Effect.yieldNow.pipe(Effect.map(() => prefs)),
          getStatus: () => Effect.succeed(defaultStatus()),
          putPreferences: (value) =>
            Effect.yieldNow.pipe(
              Effect.map(() => {
                prefs = value;

                return value;
              })
            ),
          putStatus: () => Effect.die("Filters never write status"),
        })
      );

      yield* Effect.all(
        unique.map((id) =>
          filterRules(reader, {
            op: "add",
            rule: { id, match: { from: "*" }, route: "quiet" },
          })
        ),
        { concurrency: "unbounded" }
      );

      expect(new Set(prefs.rules?.map((rule) => rule.id))).toEqual(
        new Set(unique)
      );

      yield* Effect.all(
        removed.map((id) => filterRules(reader, { id, op: "remove" })),
        { concurrency: "unbounded" }
      );

      expect(new Set(prefs.rules?.map((rule) => rule.id))).toEqual(
        new Set(unique.filter((id) => !removed.includes(id)))
      );
    }),
  { arbitrary: { runs: 30 } }
);
