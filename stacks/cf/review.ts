import type * as Plan from "alchemy/Plan";
import { Effect, FileSystem } from "effect";

import { refuse, textDigest } from "../../packages/alchemy-nest/src/files.ts";

type Summary = ReturnType<typeof Plan.describePlan>;

export const safePlan = (summary: Summary) => {
  const actions = [
    ...summary.actions.map((row) => row.action),
    ...summary.resources.flatMap((row) => [
      row.action,
      ...row.bindings.map((binding) => binding.action),
    ]),
  ];

  return !actions.some(
    (action) =>
      action === "delete" || action === "replace" || action === "orphaned"
  );
};

export const planDigest = (summary: Summary, context: string) =>
  textDigest(JSON.stringify({ context, summary }));

export const reviewPlan = <A = void, E = never, R = never>(
  file: string,
  summary: Summary,
  context: string,
  deploy?: {
    readonly expected: string;
    readonly apply: () => Effect.Effect<A, E, R>;
  }
) =>
  Effect.gen(function* review() {
    if (!safePlan(summary)) {
      return yield* refuse("Refusing destructive plan");
    }

    const fs = yield* FileSystem.FileSystem;
    const digest = planDigest(summary, context);

    if (deploy === undefined) {
      yield* fs.writeFileString(file, digest, { mode: 0o600 });

      return yield* Effect.log(`REPLICA_PLAN_DIGEST ${digest}`);
    }

    if (
      deploy.expected !== digest ||
      (yield* fs.readFileString(file)) !== digest
    ) {
      return yield* refuse("Plan changed; inspect a new plan before deploying");
    }

    yield* fs.remove(file);

    return yield* Effect.asVoid(deploy.apply());
  });
