/* oxlint-disable typescript/promise-function-async -- Fake bindings return platform Promises. */
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { expect } from "vitest";

import { hookServices } from "./hook-bindings.ts";
import type { HookBindings } from "./hook-bindings.ts";
import {
  credentialCollisions,
  HookId,
  hookSecretBinding,
} from "./hook-contracts.ts";
import { handleHook } from "./hook-http.ts";

const Value = Schema.Literals(["cred-a", "cred-b", "cred-c", "cred-d"]);

const Input = Schema.Struct({
  hooks: Schema.Array(Schema.Struct({ id: HookId, secret: Value })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4)
  ),
  pull: Value,
});

const distinct = (input: typeof Input.Type) => {
  const hooks = [
    ...new Map(input.hooks.map((hook) => [hook.id, hook])).values(),
  ];

  const unique = (secret: string) =>
    secret !== input.pull &&
    hooks.filter((hook) => hook.secret === secret).length === 1;

  return { hooks, unique };
};

it.prop(
  "a collision is reported, by binding name only, exactly when two credentials share a value",
  { input: Arbitrary.schema(Input) },
  ({ input }) => {
    const { hooks, unique } = distinct(input);

    const found = credentialCollisions(
      input.pull,
      hooks.map(({ id, secret }) => [hookSecretBinding(id), secret] as const)
    );

    const expected: string[] = hooks
      .filter(({ secret }) => !unique(secret))
      .map(({ id }) => hookSecretBinding(id));

    if (hooks.some(({ secret }) => secret === input.pull)) {
      expected.push("HOOK_PULL_CREDENTIAL");
    }

    expect(new Set(found)).toEqual(new Set(expected));
    expect(found.join(" ")).not.toMatch(/cred-/u);
  }
);

it.effect.prop(
  "the Worker refuses webhook and pull auth for any credential that collides",
  { input: Arbitrary.schema(Input) },
  ({ input }) =>
    Effect.gen(function* collisionTest() {
      const { hooks, unique } = distinct(input);
      const pullUnique = hooks.every(({ secret }) => secret !== input.pull);

      const env: HookBindings = {
        ...Object.fromEntries(
          hooks.map(({ id, secret }) => [hookSecretBinding(id), secret])
        ),
        ALERTS: {
          getByName: () => ({
            ack: () => Promise.resolve(),
            insert: () => Promise.resolve(),
            pull: () => Promise.resolve([]),
          }),
        },
        HOOK_PULL_CREDENTIAL: input.pull,
        RATE_LIMIT: { limit: () => Promise.resolve({ success: true }) },
      };

      const call = (path: string, method: string, secret: string) =>
        handleHook(
          HttpServerRequest.fromWeb(
            new Request(`https://hooks.example.invalid${path}`, {
              body: method === "POST" ? "{}" : null,
              headers: { authorization: `Bearer ${secret}` },
              method,
            })
          )
        ).pipe(
          Effect.provide(hookServices(env)),
          Effect.map(({ status }) => status)
        );

      for (const { id, secret } of hooks) {
        expect(yield* call(`/hooks/${id}`, "POST", secret)).toBe(
          unique(secret) ? 200 : 401
        );
        expect(yield* call(`/hooks/${id}/pull`, "GET", input.pull)).toBe(
          pullUnique ? 200 : 401
        );
      }
    })
);
