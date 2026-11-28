import { it } from "@effect/vitest";
import type { BaseNode, Create, Delete, Plan, Replace } from "alchemy/Plan";
import { ConfigProvider, Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import {
  isDeferredAdoption,
  qualifyRecoveryPlan,
} from "../../../stacks/nest/recovery-plan.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 700, minimum: 1 }));

const base = (fqn: string, type: string): BaseNode => ({
  bindings: [],
  downstream: [],
  mode: undefined,
  provider: {
    delete: () => Effect.die("no provider calls"),
    list: () => Effect.die("no provider calls"),
    reconcile: () => Effect.die("no provider calls"),
  },
  resource: {
    Adopt: undefined,
    Attributes: {},
    Binding: undefined,
    FQN: fqn,
    FormerFqns: undefined,
    LogicalId: fqn,
    Lookup: undefined,
    Mode: undefined,
    Namespace: undefined,
    Props: {},
    Providers: undefined,
    RemovalPolicy: "retain",
    RequiresImplementation: undefined,
    Type: type,
  },
});

const create = (fqn: string, type: string, deferred?: boolean): Create => {
  const node: Create = {
    ...base(fqn, type),
    action: "create",
    props: {},
    state: undefined,
  };

  if (deferred !== undefined) {
    node.deferredAdoption = { adopt: deferred };
  }

  return node;
};

const created = (fqn: string) => ({
  attr: {},
  bindings: [],
  downstream: [],
  fqn,
  instanceId: `fixture-${fqn}`,
  logicalId: fqn,
  namespace: undefined,
  props: {},
  providerVersion: 0,
  resourceType: "Fixture.Bucket",
  status: "created" as const,
});

const deletion = (fqn: string): Delete => ({
  ...base(fqn, "Fixture.Bucket"),
  action: "delete",
  state: created(fqn),
});

const replacement = (fqn: string): Replace => ({
  ...base(fqn, "Fixture.Bucket"),
  action: "replace",
  deferredAdoption: { adopt: true },
  deleteFirst: false,
  props: {},
  state: created(fqn),
});

const plan = (rows: readonly (Create | Replace)[], deleted?: Delete): Plan => ({
  actionDeletions: {},
  actions: {},
  cycleMembers: new Set(),
  deletions: deleted === undefined ? {} : { [deleted.resource.FQN]: deleted },
  output: undefined,
  resources: Object.fromEntries(rows.map((node) => [node.resource.FQN, node])),
});

const result = (body: Plan, enabled: boolean, legacy: boolean) =>
  qualifyRecoveryPlan(body, legacy).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { RAT_KING_RECOVER_STATE: String(enabled) },
        })
      )
    ),
    Effect.result
  );

const keys = [
  create("store/access-key", "Alchemy.Random"),
  create("store/secret-key", "Alchemy.Random"),
];

it.prop(
  "deferred adoption classifies create nodes only, not replacements or missing nodes",
  [n, Schema.Boolean],
  ([i, adopt]) => {
    const fqn = `fixture-${i}`;
    expect(
      isDeferredAdoption(plan([create(fqn, "Fixture.Bucket", adopt)]), fqn)
    ).toBe(true);
    expect(isDeferredAdoption(plan([replacement(fqn)]), fqn)).toBe(false);
    expect(isDeferredAdoption(plan([]), fqn)).toBe(false);
  }
);

it.effect.prop(
  "recovery qualification does not attach its policy to ordinary runs",
  [n, Schema.Boolean],
  ([i, legacy]) =>
    Effect.gen(function* inactiveRecovery() {
      const proposed = plan(
        [create(`plain-${i}`, "Fixture.Bucket")],
        deletion(`delete-${i}`)
      );

      expect(Result.isSuccess(yield* result(proposed, false, legacy))).toBe(
        true
      );
    })
);

it.effect.prop(
  "deferred adoption is recoverable without a credential exception",
  [n, Schema.Boolean],
  ([i, adopt]) =>
    Effect.gen(function* deferredOnly() {
      expect(
        Result.isSuccess(
          yield* result(
            plan([create(`fixture-${i}`, "Fixture.Bucket", adopt)]),
            true,
            false
          )
        )
      ).toBe(true);
    })
);

it.effect.prop(
  "legacy recovery admits the complete named Random pair alongside deferred resources",
  [n],
  ([i]) =>
    Effect.gen(function* credentialPair() {
      const candidate = plan([
        ...keys,
        create(`fixture-${i}`, "Fixture.Bucket", true),
      ]);

      expect(Result.isSuccess(yield* result(candidate, true, true))).toBe(true);
      expect(Result.isFailure(yield* result(candidate, true, false))).toBe(
        true
      );
    })
);

it.effect.prop(
  "recovery cannot regenerate exactly one of the two legacy credentials",
  [n, Schema.Literals(["store/access-key", "store/secret-key"])],
  ([i, fqn]) =>
    Effect.gen(function* partialPair() {
      const candidate = plan([
        create(fqn, "Alchemy.Random"),
        create(`fixture-${i}`, "Fixture.Bucket", true),
      ]);

      expect(Result.isFailure(yield* result(candidate, true, true))).toBe(true);
    })
);

it.effect.prop(
  "credential exception requires both the exact resource type and the exact logical path",
  [n, Schema.Boolean],
  ([i, wrongType]) =>
    Effect.gen(function* exactException() {
      const invalid = wrongType
        ? create("store/access-key", "Fixture.Bucket")
        : create(`store/access-key-${i}`, "Alchemy.Random");

      const candidate = plan([
        invalid,
        create("store/secret-key", "Alchemy.Random"),
      ]);

      expect(Result.isFailure(yield* result(candidate, true, true))).toBe(true);
    })
);

it.effect.prop(
  "recovering never admits deletions even when other rows only need adoption",
  [n],
  ([i]) =>
    Effect.gen(function* noDeletion() {
      const candidate = plan(
        [create(`fixture-${i}`, "Fixture.Bucket", true)],
        deletion(`other-${i}`)
      );

      expect(Result.isFailure(yield* result(candidate, true, false))).toBe(
        true
      );
    })
);

it.effect.prop(
  "a replacement with an adoption marker is still not a recoverable create",
  [n],
  ([i]) =>
    Effect.gen(function* noReplacement() {
      expect(
        Result.isFailure(
          yield* result(plan([replacement(`fixture-${i}`)]), true, true)
        )
      ).toBe(true);
    })
);
