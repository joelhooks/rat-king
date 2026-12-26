import { Clock, Effect, flow, Schema } from "effect";
import { constant } from "effect/Function";

import { inspectReplica } from "../../src/replica-status.ts";
import standby, { syncReplica } from "../../src/replica-worker.ts";
import type { ReplicaBindings } from "../../src/replica-worker.ts";
import type { Agent } from "./replica-agent.ts";
import type { AuthTokens } from "./replica-authtokens.ts";
import type { Desk } from "./replica-desk.ts";
import { scheduledPass } from "./replica-drill.ts";
import type { Issuer } from "./replica-issuer.ts";
import type { Mailbox } from "./replica-mailbox.ts";

export { Mailbox } from "./replica-mailbox.ts";

export { Agent } from "./replica-agent.ts";

export { Desk } from "./replica-desk.ts";

export { Issuer } from "./replica-issuer.ts";

export { AuthTokens } from "./replica-authtokens.ts";

const Input = Schema.Struct({
  name: Schema.String,
  objects: Schema.Record(Schema.String, Schema.String),
  probe: Schema.String,
});

export default {
  fetch: flow(
    (
      request: Request,
      env: {
        MAILBOX: DurableObjectNamespace<Mailbox>;
        AGENT: DurableObjectNamespace<Agent>;
        AUTH_TOKENS: DurableObjectNamespace<AuthTokens>;
        DESK: DurableObjectNamespace<Desk>;
        ISSUER: DurableObjectNamespace<Issuer>;
      } & ReplicaBindings
    ) =>
      Effect.gen(function* testReplica() {
        if (request.method !== "POST") {
          return standby.fetch(request);
        }

        const { name, objects, probe } = yield* Schema.decodeUnknownEffect(
          Input
        )(yield* Effect.promise(request.json.bind(request)));

        if (new URL(request.url).pathname === "/classes") {
          const results = [];

          for (const binding of [
            "AGENT",
            "ISSUER",
            "DESK",
            "MAILBOX",
          ] as const) {
            const cell = env[binding].getByName(
              binding === "ISSUER" ? "issuer" : name
            );

            results.push(yield* Effect.promise(constant(cell.exercise(probe))));
          }

          return Response.json(results);
        }

        if (new URL(request.url).pathname === "/drill") {
          return Response.json(yield* scheduledPass(env, objects, probe));
        }

        const stub: DurableObjectStub<Mailbox> = env.MAILBOX.getByName(name);
        const { pathname, searchParams } = new URL(request.url);

        if (pathname === "/late") {
          return Response.json(
            yield* Effect.promise(
              constant(
                stub.late(
                  searchParams.has("rehearsed"),
                  searchParams.has("delta")
                )
              )
            )
          );
        }

        if (pathname === "/bodies") {
          return Response.json(
            yield* Effect.promise(constant(stub.bodies(probe)))
          );
        }

        if (pathname === "/open") {
          return Response.json(yield* Effect.promise(constant(stub.probe())));
        }

        const cold =
          pathname === "/inspect"
            ? "unopened"
            : yield* Effect.promise(constant(stub.probe()));

        const pending = new Map(Object.entries(objects));
        const poison = new Set<string>();
        const reports: string[] = [];
        const trace: string[] = [];
        let published = probe;

        const lookup = (key: string) => {
          if (key.startsWith("pending/")) {
            trace.push("read");
          }

          const value = key === "contract" ? published : pending.get(key);

          return value === undefined
            ? null
            : Object.assign(new Response(value), {
                etag: value,
                size: value.length,
              });
        };

        const now = yield* Clock.currentTimeMillis;

        const bindings: ReplicaBindings = {
          ...env,
          REPLICA: {
            delete: flow(
              (key: string) =>
                Effect.sync(() => {
                  pending.delete(key);
                }),
              Effect.runPromise
            ),
            get: flow(lookup, Effect.succeed, Effect.runPromise),
            list: flow(
              ({ prefix }: { readonly prefix: string }) => ({
                objects: [...Object.keys(objects), ...poison].flatMap((key) =>
                  key.startsWith(prefix)
                    ? [{ key, uploaded: { getTime: constant(now) } }]
                    : []
                ),
                truncated: false,
              }),
              Effect.succeed,
              Effect.runPromise
            ),
            put: flow(
              (
                key: string,
                value: string | ReadableStream<Uint8Array>,
                options?: Parameters<ReplicaBindings["REPLICA"]["put"]>[2]
              ) =>
                Effect.sync(() => {
                  if (
                    key.startsWith("challenge/") &&
                    Schema.is(Schema.String)(value) &&
                    options !== undefined
                  ) {
                    const condition = options.onlyIf;

                    if (
                      "etagMatches" in condition
                        ? pending.get(key) !== condition.etagMatches
                        : pending.has(key)
                    ) {
                      return null;
                    }

                    pending.set(key, value);
                  }

                  if (
                    key.startsWith("status/") &&
                    Schema.is(Schema.String)(value)
                  ) {
                    reports.push(value);
                  }

                  if (key === "contract" && Schema.is(Schema.String)(value)) {
                    published = value;
                    trace.push("contract");
                  }

                  if (key.startsWith("poison/")) {
                    poison.add(key);
                  }

                  return { key };
                }),
              Effect.runPromise
            ),
          },
        };

        if (new URL(request.url).pathname === "/inspect") {
          yield* inspectReplica(bindings);

          return new Response(reports[0], {
            headers: { "X-Remaining": String(pending.size) },
          });
        }

        if (new URL(request.url).pathname === "/cron") {
          const jobs: Promise<unknown>[] = [];

          for (const cron of ["first", "overlap"]) {
            standby.scheduled({ cron }, bindings, {
              waitUntil: (job) => {
                jobs.push(job);
              },
            });
          }

          yield* Effect.all(
            jobs.map((job) => Effect.promise(constant(job))),
            { concurrency: "unbounded" }
          );
          const receipts = [];

          for (const target of [name, probe]) {
            receipts.push(
              yield* Effect.promise(
                constant(
                  env.AUTH_TOKENS.getByName(target).consume(
                    "fixture",
                    "original",
                    4_000_000_000,
                    0
                  )
                )
              )
            );
          }

          const [opening] = trace.splice(0);
          yield* syncReplica(bindings);

          return Response.json({
            contract: {
              opening,
              published,
              repeated: trace.includes("contract"),
            },
            pending: pending.size,
            poison: [...poison],
            receipts,
          });
        }

        const synced = yield* syncReplica(bindings);

        if (new URL(request.url).pathname === "/tokens") {
          const held: DurableObjectStub<AuthTokens> =
            env.AUTH_TOKENS.getByName(name);

          return Response.json({
            applied: synced.applied,
            failed: synced.failed,
            rows: yield* Effect.promise(constant(held.rows())),
          });
        }

        if (synced.failed > 0) {
          return new Response(null, { status: 409 });
        }

        const auth = env.AUTH_TOKENS.getByName(name);

        const accepted = yield* Effect.promise(
          constant(auth.consume("fixture", probe, 4_000_000_000, 0))
        );

        return Response.json({ ...synced, accepted, cold });
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed(new Response(null, { status: 409 }))
        )
      ),
    Effect.runPromise
  ),
};
