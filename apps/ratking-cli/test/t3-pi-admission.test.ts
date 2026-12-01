import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { didFor, secretName } from "@rat-king/ratking-client/name";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import { RENDERS } from "@rat-king/ratking-client/record-visibility";
import { enrolThread } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  ConfigProvider,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Scope,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runEffectModel } from "../../../packages/ratking-client/test/pass-launcher-model.ts";
import { fakeMailbox, people, seeded } from "./fixture.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u));

const Renders = Schema.Struct({ renders: Schema.Array(Schema.String) });

interface Model extends Record<string, unknown> {
  reader: "none" | "cli" | "pi";
}

it.live.prop(
  "models sends before a lease, under a CLI hold and under a Pi T3 reader",
  [Arbitrary.schema(Hex)],
  ([hex]) =>
    Effect.gen(function* admission() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const cwd = `${home}/fixture`;

      const thread = `mcp:${hex}-0123-0123-0123-0123456789ab`;

      yield* fs.makeDirectory(`${cwd}/.git`, { recursive: true });

      const env = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { HOME: home } })
      );

      const { name } = yield* enrolThread(thread, cwd).pipe(
        Effect.provide(env)
      );

      const own = yield* identity(
        didFor("did:web:{agent}.agents.example.invalid", {}, name)
      );

      const peer = yield* document(own);

      const readerMailbox = fakeMailbox([]);

      const senderMailbox = fakeMailbox([]);

      const acquired = yield* Deferred.make<boolean>();

      let presence: readonly string[] | undefined;

      const readerHttp = HttpClient.make((request) =>
        readerMailbox.http
          .execute(request)
          .pipe(
            Effect.tap((response) =>
              request.url.endsWith(".acquireLease") && response.status === 200
                ? Deferred.succeed(acquired, true)
                : Effect.void
            )
          )
      );

      const senderHttp = HttpClient.make((request) =>
        request.url.includes("getPresence") &&
        request.url.includes(encodeURIComponent(own.did))
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  did: own.did,
                  held: presence !== undefined,
                  renders: presence ?? [],
                })
              )
            )
          : senderMailbox.http.execute(request)
      );

      const reader = harness(
        yield* fs.makeTempDirectoryScoped(),
        readerHttp,
        [],
        {
          secrets: new Map([[secretName(name), JSON.stringify(own)]]),
        }
      );

      const sender = harness(
        yield* fs.makeTempDirectoryScoped(),
        senderHttp,
        [],
        {
          secrets: seeded(yield* people),
        }
      );

      yield* Effect.gen(function* runModel() {
        const inbox = yield* Inbox;

        const ratking = yield* RatKing;

        const scope = yield* Scope.Scope;

        yield* inbox.attach("tester");
        yield* Directory.use((directory) => directory.record(name, peer));

        const acquirePi = Effect.gen(function* acquire() {
          yield* RatKing.use((pi) =>
            pi.run(
              {
                alive: () => true,
                env: Option.some(name),
                pane: Option.none(),
                pid: process.pid,
                reads: true,
                session: "pi-t3-fixture",
                t3Thread: { cwd, thread },
              },
              () => Effect.void
            )
          ).pipe(
            Effect.provide(Layer.merge(reader, env), { local: true }),
            Effect.provideService(Scope.Scope, scope),
            Effect.forkIn(scope)
          );

          yield* Deferred.await(acquired).pipe(Effect.timeout("2 seconds"));

          const lease = readerMailbox.calls.find((call) =>
            call.nsid.endsWith(".acquireLease")
          );

          presence = (yield* Schema.decodeUnknownEffect(Renders)(lease?.body))
            .renders;
        });

        const model: Model = { reader: "none" };

        const send = {
          check: () => true,
          run: (state: Model) =>
            Effect.gen(function* attemptSend() {
              const outcome = yield* ratking
                .send(name, "mail to T3")
                .pipe(Effect.result);

              if (state.reader === "pi") {
                expect(outcome._tag).toBe("Success");
              } else {
                expect(outcome._tag).toBe("Failure");
                expect(
                  Result.isFailure(outcome) &&
                    "code" in outcome.failure &&
                    outcome.failure.code
                ).toBe("T3Undeliverable");
              }

              expect(senderMailbox.sends).toHaveLength(
                state.reader === "pi" ? 1 : 0
              );
            }),
          toString: () => "send-to-thread",
        };

        yield* runEffectModel(
          () => ({ model, real: {} }),
          [
            send,
            {
              check: () => true,
              run: (state) =>
                Effect.sync(() => {
                  state.reader = "cli";
                  presence = RENDERS;
                }),
              toString: () => "hold-without-thread-delivery",
            },
            send,
            {
              check: () => true,
              run: (state) =>
                acquirePi.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      state.reader = "pi";
                    })
                  )
                ),
              toString: () => "start-pi-reader",
            },
            send,
          ]
        );
      }).pipe(Effect.provide(Layer.merge(sender, env)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 15_000 }
);
