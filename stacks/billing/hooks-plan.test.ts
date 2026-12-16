// @effect-diagnostics nodeBuiltinImport:off -- Offline CLI proof executes a child Node process, never a provider API.
import { spawnSync } from "node:child_process";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { hookSecretBinding } from "../../apps/billing-ingress/hook-contracts.ts";

const Rendered = Schema.Struct({
  mode: Schema.Literal(
    "offline-empty-state-assumption-NOT-live-reconciliation"
  ),
  plan: Schema.Struct({
    actions: Schema.Array(Schema.Unknown),
    resources: Schema.Array(
      Schema.Struct({
        action: Schema.Literal("create"),
        bindings: Schema.Array(
          Schema.Struct({
            action: Schema.Literal("create"),
            sid: Schema.String,
          })
        ),
        resourceType: Schema.Literal("Cloudflare.Worker"),
      })
    ),
  }),
  surface: Schema.Struct({
    hooks: Schema.Array(Schema.String),
    hostname: Schema.String,
    secrets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.Literal("secret_text"),
        value: Schema.Literal("[REDACTED]"),
      })
    ),
  }),
});

const plan = (directory: string, env: Record<string, string>) =>
  spawnSync(
    process.execPath,
    [new URL("hooks-cli.ts", import.meta.url).pathname, "plan"],
    {
      encoding: "utf-8",
      env: {
        ALCHEMY_TELEMETRY_DISABLED: "1",
        HOME: directory,
        PATH: process.env.PATH,
        RAT_KING_STATE_DIR: directory,
        ...env,
      },
      timeout: 25_000,
    }
  );

it.effect.prop(
  "offline plan has one new Worker with one secret binding per hook and no other new secrets",
  {
    ids: Schema.Array(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,10}$/u))
    ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    seed: Schema.Int,
  },
  ({ ids, seed }) =>
    Effect.gen(function* planTest() {
      const unique = [...new Set(ids)];
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "hooks-offline-proof-",
      });

      const hostname = `hooks${Math.abs(seed)}.example.invalid`;

      const result = plan(directory, {
        RAT_KING_HOOKS_HOSTNAME: hostname,
        RAT_KING_HOOK_IDS: unique.join(","),
      });

      expect(result.status).toBe(0);
      const start = result.stdout.indexOf('{\n  "mode"');
      expect(start).toBeGreaterThanOrEqual(0);

      const rendered = yield* Schema.decodeEffect(
        Schema.fromJsonString(Rendered)
      )(result.stdout.slice(start));

      const secrets = [
        "HOOK_PULL_CREDENTIAL",
        ...unique.map(hookSecretBinding),
      ];

      expect(rendered.plan.resources).toHaveLength(1);
      expect(rendered.plan.actions).toHaveLength(0);
      expect(
        rendered.plan.resources[0]?.bindings.map(({ sid }) => sid).toSorted()
      ).toEqual(["ALERTS", "RATE_LIMIT", ...secrets].toSorted());
      expect(rendered.surface.hooks).toEqual(unique);
      expect(rendered.surface.hostname).toBe(hostname);
      expect(rendered.surface.secrets.map(({ name }) => name)).toEqual(secrets);
      expect(result.stdout).not.toContain("offline-unset");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.effect.prop(
  "a plan refuses credentials that share a value, naming bindings and never values",
  {
    ids: Schema.Array(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,10}$/u))
    ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  },
  ({ ids }) =>
    Effect.gen(function* collisionPlan() {
      const unique = [...new Set(ids)];
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "hooks-collision-proof-",
      });

      const result = plan(directory, {
        ...Object.fromEntries(
          unique.map((id) => [hookSecretBinding(id), "shared-cred-value"])
        ),
        HOOK_PULL_CREDENTIAL: "shared-cred-value",
        RAT_KING_HOOKS_HOSTNAME: "hooks.example.invalid",
        RAT_KING_HOOK_IDS: unique.join(","),
      });

      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        "Hook credentials must be distinct"
      );
      expect(result.stdout + result.stderr).not.toContain("shared-cred-value");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 30_000 }
);

it("a hooks deploy without explicit approval is refused", () => {
  const denied = spawnSync(
    process.execPath,
    [new URL("hooks-cli.ts", import.meta.url).pathname, "deploy"],
    {
      encoding: "utf-8",
      env: { ALCHEMY_TELEMETRY_DISABLED: "1" },
      timeout: 10_000,
    }
  );

  expect(denied.status).not.toBe(0);
  expect(denied.stdout + denied.stderr).toContain(
    "Explicit hooks deploy approval required"
  );
}, 15_000);
