import type * as Plan from "alchemy/Plan";
import { Effect, FileSystem } from "effect";

import { refuse, textDigest } from "../../packages/alchemy-nest/src/files.ts";

export const generation = (
  fqn: string,
  state: { readonly status: string } | undefined
) => ({
  fqn,
  hasOld: state !== undefined && "old" in state,
  status: state?.status,
});

type Summary = ReturnType<typeof Plan.describePlan> & {
  readonly generations: readonly ReturnType<typeof generation>[];
};

export const safePlan = (summary: Summary) => {
  if (
    summary.generations.some(
      ({ status, hasOld }) =>
        hasOld || status === "replacing" || status === "replaced"
    )
  ) {
    return false;
  }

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
