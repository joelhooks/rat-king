import { make } from "@alchemy.run/domain/InMemory";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Predicate, Result, Schema } from "effect";
import { assert, expect } from "vitest";

import {
  Disposition,
  dispositionKey,
  GitSha,
  PrDisposition,
  prIdFor,
  RecordPrDisposition,
  Work,
  workHandlers,
  WorkMemory,
  WorkStore,
} from "../src/work.ts";
import type { UntriagedPr } from "../src/work.ts";
import { owners, repo } from "./fixtures.ts";

const PrIndex = Schema.Literals([0, 1, 2]);

const Step = Schema.Struct({
  disposition: Schema.Literals([0, 1, 2, 3, 4, 5]),
  head: Schema.Literals([0, 1]),
  misaddressed: Schema.Boolean,
  pr: PrIndex,
});

const History = Schema.Array(Step).check(
  Schema.isMinLength(12),
  Schema.isMaxLength(40)
);

const numberOf = (index: number) => index + 101;

const idOf = (index: number) => prIdFor(repo, numberOf(index));

const heads = [
  GitSha.make("a".repeat(40)),
  GitSha.make("b".repeat(40)),
] as const;

const dispositionFor = (
  variant: 0 | 1 | 2 | 3 | 4 | 5,
  pr: number,
  head: 0 | 1
): Disposition =>
  ({
    0: () => Disposition.cases["open-needs-triage"].make({}),
    1: () =>
      Disposition.cases["closed-superseded"].make({
        successor: idOf((pr + 1) % 3),
      }),
    2: () =>
      Disposition.cases["closed-superseded"].make({ successor: idOf(pr) }),
    3: () =>
      Disposition.cases["transferred-to-desk"].make({ desk: "rats-nest desk" }),
    4: () =>
      Disposition.cases["retained-design-artifact"].make({
        location: "docs/design.md",
      }),
    5: () => Disposition.cases.merged.make({ mergeSha: heads[head] }),
  })[variant]();

interface ModelPr {
  disposition: Disposition;
  head: number;
}

it.effect.prop(
  "PR dispositions reject misaddressed, self-superseding and post-merge changes, ignore repeats, and list exactly the untriaged PRs",
  [Arbitrary.schema(History)],
  ([history]) => {
    const time = { now: 0 };

    const { control, layer } = make({ manual: true, now: () => time.now });

    const world = Work.layer(workHandlers).pipe(
      Layer.provideMerge(Layer.mergeAll(layer, WorkMemory))
    );

    return Effect.gen(function* replayDispositions() {
      const prs = yield* PrDisposition;
      const store = yield* WorkStore;
      const model = new Map<number, ModelPr>();

      for (const step of history) {
        time.now += 1000;

        const disposition = dispositionFor(
          step.disposition,
          step.pr,
          step.head
        );

        const current = model.get(step.pr);

        const result = yield* prs
          .send(
            idOf(step.pr),
            new RecordPrDisposition({
              actor: owners[step.pr],
              disposition,
              headSha: heads[step.head],
              number: numberOf(step.misaddressed ? (step.pr + 1) % 3 : step.pr),
              proof: "gh pr view evidence",
              repo,
            })
          )
          .pipe(Effect.result);

        if (step.misaddressed) {
          assert(Result.isFailure(result), "Misaddressed PR accepted");
          expect(result.failure._tag).toBe("InvalidPrTarget");

          continue;
        }

        if (step.disposition === 2) {
          assert(Result.isFailure(result), "Self successor accepted");
          expect(result.failure._tag).toBe("SelfSuccessor");

          continue;
        }

        if (
          current !== undefined &&
          current.head === step.head &&
          dispositionKey(current.disposition) === dispositionKey(disposition)
        ) {
          assert(Result.isSuccess(result), "Repeated disposition refused");
          expect(result.success.events).toStrictEqual([]);

          continue;
        }

        if (Predicate.isTagged(current?.disposition, "merged")) {
          assert(Result.isFailure(result), "Merged PR changed disposition");
          expect(result.failure._tag).toBe("PrAlreadyMerged");

          continue;
        }

        assert(Result.isSuccess(result), "Valid disposition refused");

        expect(result.success.events).toMatchObject([
          { previous: current?.disposition._tag ?? null },
        ]);

        model.set(step.pr, { disposition, head: step.head });
      }

      yield* control.drain;
      const listed: UntriagedPr[] = [];
      let after: string | undefined;

      for (let page = 0; page < 4; page += 1) {
        const result = yield* store.untriagedPrs({ repo }, { after, take: 1 });
        listed.push(...result.entries);

        if (result.cursor === null) {
          break;
        }

        after = result.cursor;
      }

      expect(listed.map(({ number }) => number)).toStrictEqual(
        [...model.entries()]
          .flatMap(([index, pr]) =>
            Predicate.isTagged(pr.disposition, "open-needs-triage")
              ? [numberOf(index)]
              : []
          )
          .toSorted((left, right) => left - right)
      );
    }).pipe(Effect.provide(world));
  },
  { arbitrary: { runs: 200 }, timeout: 60_000 }
);
