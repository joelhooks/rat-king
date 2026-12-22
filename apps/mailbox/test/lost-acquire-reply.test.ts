import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import type * as Lease from "@rat-king/lexicon/runtime.lease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import {
  Arbitrary,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
  Scope,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  fakeMailbox,
  quietSocket,
} from "../../../packages/pi-ratking/test/fake-mailbox.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  RatKing,
  ReaderState,
} from "../../../packages/ratking-client/src/ratking.ts";
import { runEffectModel } from "../../../packages/ratking-client/test/pass-launcher-model.ts";
import { LeaseAuthority, leaseLayer } from "../src/lease.ts";
import type { LeaseInterface } from "../src/lease.ts";
import { testStoreFor } from "./helpers.ts";

const did = "did:web:tester.agents.example.invalid";

const session = "same-reader";

const TTL_MS = 300_000;

const RETURN_BOUND_MS = 120_000;

const Step = Schema.Struct({
  downAfterMs: Schema.Union([
    Schema.Literal(0),
    Schema.Int.check(Schema.isBetween({ maximum: 420_000, minimum: 310_000 })),
  ]),
  lost: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 1 })),
  reply: Schema.Literals(["error", "silence"]),
});

type Answer =
  | { readonly error: string }
  | { readonly lease: Lease.MainValue }
  | { readonly released: boolean };

const answer = (
  request: HttpClientRequest.HttpClientRequest,
  body: Answer,
  status = 200
) => HttpClientResponse.fromWeb(request, Response.json(body, { status }));

const decode = <A, I>(
  schema: Schema.Codec<A, I>,
  request: HttpClientRequest.HttpClientRequest
) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
        new TextDecoder().decode(request.body.body)
      ).pipe(Effect.orDie)
    : Effect.die("no body");

interface Fault {
  down: boolean;
  downAfter: boolean;
  lost: number;
  reply: (typeof Step.Type)["reply"];
}

const unavailable = (request: HttpClientRequest.HttpClientRequest) =>
  answer(request, { error: "MailboxUnavailable" }, 503);

const lossyMailbox = (leases: LeaseInterface) => {
  const rest = fakeMailbox("accept");

  const fault: Fault = {
    down: false,
    downAfter: false,
    lost: 0,
    reply: "error",
  };

  const http = HttpClient.make((request) =>
    Effect.gen(function* serve() {
      const { pathname, searchParams } = new URL(request.url);

      if (fault.down) {
        return unavailable(request);
      }

      const replying = <A extends Answer>(
        lease: Effect.Effect<A, { readonly error: string }>
      ) =>
        lease.pipe(
          Effect.map((value) => answer(request, value)),
          Effect.catch(({ error }) =>
            Effect.succeed(answer(request, { error }, 409))
          )
        );

      if (pathname.endsWith(".acquireLease")) {
        const reply = yield* replying(
          leases
            .acquire(yield* decode(Acquire.Input, request))
            .pipe(Effect.map((lease) => ({ lease })))
        );

        if (fault.lost === 0) {
          return reply;
        }

        fault.lost -= 1;
        fault.down = fault.lost === 0 && fault.downAfter;

        return fault.reply === "silence"
          ? yield* Effect.never
          : unavailable(request);
      }

      if (pathname.endsWith(".renewLease")) {
        return yield* replying(
          leases
            .renew(yield* decode(Renew.Input, request))
            .pipe(Effect.map((lease) => ({ lease })))
        );
      }

      if (pathname.endsWith(".releaseLease")) {
        return yield* replying(
          leases
            .release(yield* decode(Release.Input, request))
            .pipe(Effect.as({ released: true }))
        );
      }

      if (pathname.endsWith(".resolveLease")) {
        return yield* replying(
          leases
            .resolve(searchParams.get("did") ?? "")
            .pipe(Effect.map((lease) => ({ lease })))
        );
      }

      return yield* rest.http.execute(request);
    })
  );

  return { fault, http };
};

const tick = (millis: number, settle: number) =>
  TestClock.adjust(millis).pipe(
    Effect.andThen(TestClock.withLive(Effect.sleep(settle)))
  );

const outage = (millis: number) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(millis / 5000) }),
    () => tick(5000, 5),
    { discard: true }
  );

const within = (reached: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let elapsed = 0; elapsed < RETURN_BOUND_MS; elapsed += 1000) {
      if (yield* reached) {
        return true;
      }

      yield* tick(1000, elapsed < 30_000 ? 5 : 40);
    }

    return yield* reached;
  });

it.effect.prop(
  "a reader whose acquire was granted but never answered adopts that grant within seconds instead of waiting out its own lease",
  {
    steps: Arbitrary.array(Arbitrary.schema(Step), {
      maxLength: 3,
      minLength: 1,
    }),
  },
  ({ steps }) =>
    Effect.gen(function* lostReplies() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { layer: store } = yield* testStoreFor(did);

      const leases = yield* LeaseAuthority.pipe(
        Effect.provide(leaseLayer.pipe(Layer.provide(store)))
      );

      const { fault, http } = lossyMailbox(leases);

      yield* Effect.gen(function* proof() {
        const ratking = yield* RatKing;
        const scope = yield* Effect.scope;

        const live = (generation: number) =>
          ratking.status.pipe(
            Effect.map(
              ({ reader }) =>
                ReaderState.$is("Live")(reader) &&
                reader.generation === generation
            )
          );

        yield* runEffectModel(
          () => ({ model: { generation: 0 }, real: {} }),
          steps.map((step) => ({
            check: () => true,
            run: (model: { generation: number }) =>
              Effect.gen(function* loseReplies() {
                const booted = model.generation > 0;

                if (booted) {
                  fault.down = true;
                  yield* outage(TTL_MS + 10_000);
                }

                Object.assign(fault, {
                  down: false,
                  downAfter: step.downAfterMs > 0,
                  lost: step.lost,
                  reply: step.reply,
                });

                if (!booted) {
                  yield* ratking
                    .run(
                      {
                        alive: () => true,
                        env: Option.some("tester"),
                        pane: Option.none(),
                        pid: 1,
                        session,
                      },
                      () => Effect.void
                    )
                    .pipe(Effect.provideService(Scope.Scope, scope));
                }

                expect(yield* within(Effect.sync(() => fault.lost === 0))).toBe(
                  true
                );
                model.generation += 1;

                if (step.downAfterMs > 0) {
                  yield* outage(step.downAfterMs);
                  fault.down = false;
                  model.generation += 1;
                }

                expect(yield* within(live(model.generation))).toBe(true);
                expect((yield* leases.resolve(did)).generation).toBe(
                  model.generation
                );
              }),
            toString: () => JSON.stringify(step),
          }))
        );
      }).pipe(
        Effect.provide(Layer.provideMerge(harness(state, http), quietSocket))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 120_000 }
);
