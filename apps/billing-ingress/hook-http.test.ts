// @effect-diagnostics nodeBuiltinImport:off -- Node SQLite is the offline Durable Object storage adapter.
/* oxlint-disable typescript/promise-function-async -- Fake bindings return platform Promises. */
import { DatabaseSync } from "node:sqlite";

import { it } from "@effect/vitest";
import { Arbitrary, Effect, Match, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { expect } from "vitest";

import { BODY_LIMIT } from "./contracts.ts";
import type { AlertValue } from "./contracts.ts";
import { hookServices } from "./hook-bindings.ts";
import type { HookBindings } from "./hook-bindings.ts";
import { HookId, hookSecretBinding } from "./hook-contracts.ts";
import { handleHook } from "./hook-http.ts";
import { initialize, queueMethods } from "./queue.ts";

const Mode = Schema.Literals([
  "ok",
  "replay",
  "replay-acked",
  "missing",
  "wrong",
  "cross",
  "unknown",
  "malformed",
  "rate",
  "oversize",
  "invalid",
  "method",
  "pull",
  "ack",
  "pull-denied",
  "ack-denied",
]);

const statusOf = {
  ack: 200,
  "ack-denied": 401,
  cross: 401,
  invalid: 400,
  malformed: 404,
  method: 405,
  missing: 401,
  ok: 200,
  oversize: 413,
  pull: 200,
  "pull-denied": 401,
  rate: 429,
  replay: 200,
  "replay-acked": 200,
  unknown: 404,
  wrong: 401,
} as const;

const Input = Schema.Struct({
  hooks: Schema.Array(HookId).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(4)
  ),
  mode: Mode,
  payload: Schema.Json,
  stranger: HookId,
});

const sqlQueue = () => {
  const database = new DatabaseSync(":memory:");

  const sql = {
    exec: (query: string, ...values: readonly (string | number | null)[]) =>
      database.prepare(query).all(...values),
    transaction: <A>(operation: () => A) => {
      database.exec("BEGIN");

      try {
        const result = operation();
        database.exec("COMMIT");

        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };

  initialize(sql);

  return { database, queue: queueMethods(sql) };
};

it.effect.prop(
  "routes each hook by its own secret, refuses before any DO stub, and dedupes replays",
  { input: Arbitrary.schema(Input) },
  ({ input }) =>
    Effect.gen(function* test() {
      const hooks = [...new Set(input.hooks)];

      if (hooks.length < 2 || hooks.includes(input.stranger)) {
        return;
      }

      const [hook = "", other = ""] = hooks;
      const outer = yield* Effect.context();
      // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- The fake Durable Object binding is a Promise boundary.
      const run = Effect.runPromiseWith(outer);
      const secretFor = (name: string) => `secret-${name}-${input.mode}`;
      const stubs: string[] = [];
      let limitCalls = 0;
      const queues = new Map<string, ReturnType<typeof sqlQueue>>();

      const queueFor = (name: string) => {
        const existing = queues.get(name);

        if (existing !== undefined) {
          return existing.queue;
        }

        const created = sqlQueue();
        queues.set(name, created);

        return created.queue;
      };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const { database } of queues.values()) {
            database.close();
          }
        })
      );

      const env: HookBindings = {
        ...Object.fromEntries(
          hooks.map((name) => [hookSecretBinding(name), secretFor(name)])
        ),
        ALERTS: {
          getByName: (name) => {
            stubs.push(name);
            const queue = queueFor(name);

            return {
              ack: (ids) => run(queue.ack(ids)),
              insert: (alert: AlertValue) => run(queue.insert(alert)),
              pull: () => run(queue.pull()),
            };
          },
        },
        HOOK_PULL_CREDENTIAL: `pull-${input.mode}`,
        RATE_LIMIT: {
          limit: () => {
            limitCalls += 1;

            return Promise.resolve({ success: input.mode !== "rate" });
          },
        },
      };

      const services = hookServices(env);
      const { mode } = input;

      const path = Match.value(mode).pipe(
        Match.when("unknown", () => `/hooks/${input.stranger}`),
        Match.when("malformed", () => `/hooks/${hook.toUpperCase()}_x`),
        Match.whenOr("pull", "pull-denied", () => `/hooks/${hook}/pull`),
        Match.whenOr("ack", "ack-denied", () => `/hooks/${hook}/ack`),
        Match.orElse(() => `/hooks/${hook}`)
      );

      const method = ["pull", "pull-denied", "method"].includes(mode)
        ? "GET"
        : "POST";

      const authorization = Match.value(mode).pipe(
        Match.when("missing", () => null),
        Match.when("wrong", () => `Bearer ${secretFor(hook)}-wrong`),
        Match.when("cross", () => `Bearer ${secretFor(other)}`),
        Match.whenOr("pull", "ack", () => `Bearer pull-${mode}`),
        Match.whenOr(
          "pull-denied",
          "ack-denied",
          () => `Bearer ${secretFor(hook)}`
        ),
        Match.orElse(() => `Bearer ${secretFor(hook)}`)
      );

      const body = Match.value(mode).pipe(
        Match.when("oversize", () => "x".repeat(BODY_LIMIT + 1)),
        Match.when("invalid", () => "{"),
        Match.whenOr("ack", "ack-denied", () => JSON.stringify({ ids: [] })),
        Match.orElse(() => JSON.stringify(input.payload))
      );

      const send = () => {
        const headers: Record<string, string> = {};

        if (authorization !== null) {
          headers.authorization = authorization;
        }

        const options: RequestInit = { headers, method };

        if (method === "POST") {
          options.body = body;
        }

        return handleHook(
          HttpServerRequest.fromWeb(
            new Request(`https://hooks.example.invalid${path}`, options)
          )
        ).pipe(Effect.provide(services));
      };

      const response = yield* send();
      expect(response.status).toBe(statusOf[mode]);

      if (mode === "replay") {
        expect((yield* send()).status).toBe(200);
      }

      if (mode === "replay-acked") {
        const first = yield* queueFor(hook).pull();
        expect(first).toHaveLength(1);
        yield* queueFor(hook).ack(first.map(({ id }) => id));
        expect((yield* send()).status).toBe(200);
      }

      expect(new Set(stubs)).toEqual(
        statusOf[mode] === 200 ? new Set([hook]) : new Set()
      );

      const posted = [
        "ok",
        "replay",
        "replay-acked",
        "rate",
        "oversize",
        "invalid",
      ].includes(mode);

      const requests = mode.startsWith("replay") ? 2 : 1;
      expect(limitCalls).toBe(posted ? requests : 0);

      const stored =
        queues.get(hook) === undefined ? [] : yield* queueFor(hook).pull();

      expect(stored).toHaveLength(mode === "ok" || mode === "replay" ? 1 : 0);
      expect(queues.has(other)).toBe(false);
    }).pipe(Effect.scoped)
);
