import { it } from "@effect/vitest";
import { Data, Effect, Fiber, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  boundDeploy,
  observeAttempt,
} from "../../../stacks/nest/ship-attempt.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const number = integer(1, 1000);

class FixtureFailure extends Data.TaggedError("FixtureFailure")<{
  readonly message: string;
}> {}

const events = "/fixture/attempt/restart-events.jsonl";

const fsWith = (text: string) =>
  FileSystem.makeNoop({
    readFileString: (path) => {
      expect(path).toBe(events);

      return Effect.succeed(text);
    },
  });

const row = (durationSeconds: number) =>
  JSON.stringify({ durationSeconds, phase: "completed", restarted: true });

it.effect.prop(
  "an attempt journal tolerates blank lines without losing observations before or after them",
  [number, number],
  ([a, b]) =>
    Effect.gen(function* readJournal() {
      const verdict = yield* observeAttempt(events, {
        code: 0,
        stderrTail: undefined,
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          fsWith(`\n${row(a)}\n\n${row(b)}\n`)
        )
      );

      expect(verdict).toEqual({
        celldRestarted: true,
        restartReason: "celld restarted; cause not recorded",
        restartSeconds: a + b,
        result: "success",
      });
    })
);

it.effect.prop(
  "a malformed middle journal row cannot quietly disappear from a restart verdict",
  [number],
  ([n]) =>
    Effect.gen(function* incompleteJournal() {
      const result = yield* observeAttempt(events, {
        code: 0,
        stderrTail: undefined,
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          fsWith(`${row(n)}\n{malformed\n${row(n + 1)}\n`)
        ),
        Effect.flip
      );

      expect(result._tag).toBe("SchemaError");
    })
);

it.effect.prop(
  "failed candidate excerpts retain their exit prefix and never exceed the receipt's 2048-character cap",
  [number, integer(2048, 2300)],
  ([code, length]) =>
    Effect.gen(function* candidateExcerpt() {
      const stderrTail = "x".repeat(length);

      const verdict = yield* observeAttempt(events, { code, stderrTail }).pipe(
        Effect.provideService(FileSystem.FileSystem, fsWith(""))
      );

      expect(verdict).toMatchObject({
        result: "failed",
        stderrTail: `candidate deploy exited ${code}: ${stderrTail}`.slice(
          0,
          2048
        ),
      });
    })
);

it.effect.prop(
  "a fleet refusal is preserved by the deploy deadline adapter",
  [number],
  ([n]) =>
    Effect.gen(function* preserveDiagnosis() {
      const refusal = new FleetError({ reason: `fixture refusal ${n}` });
      expect(yield* boundDeploy(Effect.fail(refusal)).pipe(Effect.flip)).toBe(
        refusal
      );
    })
);

it.effect.prop(
  "other deploy failures do not report a confirmed restart",
  [number],
  ([n]) =>
    Effect.gen(function* uncertainDeployFailure() {
      const result = yield* boundDeploy(
        Effect.fail(new FixtureFailure({ message: `fixture ${n}` }))
      ).pipe(Effect.flip);

      expect(result.reason).toContain(
        "Candidate deploy failed; restart outcome unknown:"
      );
      expect(result.reason).not.toContain("timed out");
    })
);

it.effect.prop(
  "candidate attempts are interrupted at twenty minutes, with restart outcome still unknown",
  [integer(1, 60_000)],
  ([headroom]) =>
    Effect.gen(function* boundCandidate() {
      const outcome = yield* boundDeploy(
        Effect.sleep(1_200_000 + headroom)
      ).pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust(1_200_000);
      expect((yield* Fiber.join(outcome)).reason).toBe(
        "Candidate deploy failed; restart outcome unknown: timed out after 20 min"
      );
    })
);
