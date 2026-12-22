/* oxlint-disable typescript/promise-function-async -- fast-check model command Promise boundary. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import {
  layer as mailboxLayer,
  ownIdentity,
  prepare,
  RatKingMailbox,
} from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { RatKing, SendPhase } from "@rat-king/ratking-client/ratking";
import {
  RelayJournal,
  RelayOutbound,
  RelayRecord,
} from "@rat-king/ratking-client/relay";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { assert, expect } from "vitest";

import { WebSocketPort } from "../../mailbox-client/src/watch.ts";
import { document, identity } from "../../mailbox-client/test/identity.ts";
import { harness } from "./harness.ts";

const Name = Schema.Literals(["person", "carol", "dave", "ea"]);

type NameValue = typeof Name.Type;

const Step = Schema.Struct({
  action: Schema.Literals(["send", "ask", "reply"]),
  cc: Schema.Array(Name).check(Schema.isMaxLength(3)),
  copy: Schema.Literals(["accept", "reject", "stall"]),
  encrypt: Schema.Boolean,
  replyAll: Schema.Boolean,
  to: Name,
});

const Original = Schema.Struct({
  cc: Schema.Array(Schema.Literals(["carol", "dave"])).check(
    Schema.isMaxLength(2)
  ),
  copyOutbound: Schema.Boolean,
});

interface Model {
  copyIds: string[];
  open: boolean;
}

const ENDPOINT = "https://mailbox.example.invalid";

const SERVICE = "did:web:mailbox.example.invalid";

const didOf = (name: string) => `did:web:${name}.agents.example.invalid`;

const unique = (names: readonly string[]) => [...new Set(names)];

const json = (
  request: HttpClientRequest.HttpClientRequest,
  body: typeof Schema.Json.Type,
  status = 200
) => HttpClientResponse.fromWeb(request, Response.json(body, { status }));

const socketPort = Layer.succeed(WebSocketPort, {
  connect: () => {
    const events = new EventTarget();

    return {
      addEventListener: (type, listener, options) => {
        events.addEventListener(type, listener, options);
      },
      close: () => {},
      readyState: 1,
      removeEventListener: (type, listener) => {
        events.removeEventListener(type, listener);
      },
      send: () => {
        queueMicrotask(() => {
          events.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify({ seq: 1 }) })
          );
        });
      },
    };
  },
});

const until = (check: () => boolean) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail("waiting"))).pipe(
    Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 4000 }),
    Effect.ignore
  );

it.live.prop(
  "front desk model: reply reaches an original the desk never injected; copyOutbound sends exactly one silent-ready copy per desk send, and a rejected or stalled copy never fails or delays it",
  [Original, Schema.Array(Step).check(Schema.isMaxLength(5))],
  ([original, steps]) =>
    Effect.gen(function* deskModel() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();

      const people = {
        carol: yield* identity(didOf("carol")),
        dave: yield* identity(didOf("dave")),
        ea: yield* identity(didOf("ea")),
        person: yield* identity(didOf("person")),
        tester: yield* identity(didOf("tester")),
      };

      const documents = {
        carol: yield* document(people.carol),
        dave: yield* document(people.dave),
        ea: yield* document(people.ea),
        person: yield* document(people.person),
        tester: yield* document(people.tester),
      };

      const nameOf = new Map(
        Object.keys(people).map((name) => [didOf(name), name])
      );

      const noHttp = HttpClient.make((request) =>
        Effect.die(`Unexpected request ${request.url}`)
      );

      const sealed = yield* Effect.gen(function* sealOriginal() {
        const client = yield* prepare({
          endpoint: ENDPOINT,
          own: yield* ownIdentity(people.person),
          peers: [documents.tester],
          serviceDid: SERVICE,
        });

        return yield* client.seal(
          people.tester.did,
          (id) =>
            Schema.encodeSync(PayloadJson)({
              body: "original",
              cc: original.cc,
              from: "person",
              thread: id,
              to: "tester",
            }),
          { encrypt: true }
        );
      }).pipe(
        Effect.scoped,
        Effect.provideService(HttpClient.HttpClient, noHttp)
      );

      const X = sealed.aad.messageId;

      const receipt = {
        message: { messageId: X, senderDid: people.person.did },
        recipientDid: people.tester.did,
        seq: 1,
        state: "accepted",
      };

      const openAs = (
        reader: typeof people.ea,
        envelope: Defs.EncryptedEnvelopeValue
      ) =>
        RatKingMailbox.use((mailbox) => mailbox.open(envelope)).pipe(
          Effect.provide(
            mailboxLayer({
              documents: [documents.tester],
              endpoint: ENDPOINT,
              identity: reader,
              serviceDid: SERVICE,
            })
          ),
          Effect.provideService(HttpClient.HttpClient, noHttp)
        );

      const acked = yield* Deferred.make<boolean>();
      let acquired = false;
      let restarted = false;
      let acknowledgments = 0;
      const copyModes = new Map<string, (typeof Step.Type)["copy"]>();

      const sends: Defs.EncryptedEnvelopeValue[] = [];
      const forwards: (typeof RelayRecord.Type)[] = [];

      const copies: {
        readonly envelope: Defs.EncryptedEnvelopeValue;
        readonly record: typeof RelayOutbound.Type;
      }[] = [];

      const firstRunModel: Model = { copyIds: [], open: true };

      const expectCopies = (ids: readonly string[]) => {
        const distinctEnvelopes = new Map<
          string,
          Defs.EncryptedEnvelopeValue
        >();

        const originals: string[] = [];

        for (const { envelope, record } of copies) {
          const id = envelope.aad.messageId;
          const prior = distinctEnvelopes.get(id);

          if (prior === undefined) {
            distinctEnvelopes.set(id, envelope);
            originals.push(record.id);
          } else {
            expect(envelope).toEqual(prior);
          }
        }

        expect(originals.toSorted()).toEqual(ids.toSorted());
      };

      const leaseUntil = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 300_000)
      );

      const http = HttpClient.make((request) =>
        Effect.gen(function* mailbox() {
          const nsid = new URL(request.url).pathname.replace("/xrpc/", "");

          return yield* Match.value(nsid).pipe(
            Match.when("sh.mschf.ratking.mailbox.list", () =>
              Effect.gen(function* list() {
                const seq = restarted ? 2 : 1;

                const after = Number(
                  new URL(request.url).searchParams.get("afterSeq") ?? 0
                );

                const output = yield* Schema.decodeUnknownEffect(
                  Schema.toType(List.Output)
                )({
                  events:
                    acquired && after < seq
                      ? [
                          {
                            $type: "sh.mschf.ratking.defs#messageEvent",
                            envelope: sealed,
                            receipt: restarted
                              ? { ...receipt, state: "delivered" }
                              : receipt,
                            seq,
                          },
                        ]
                      : [],
                  throughSeq: acquired ? seq : 0,
                });

                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    yield* Schema.encodeEffect(
                      Schema.fromJsonString(List.Output)
                    )(output),
                    { headers: { "content-type": "application/json" } }
                  )
                );
              })
            ),
            Match.when("sh.mschf.ratking.runtime.acquireLease", () =>
              Effect.sync(() => {
                acquired = true;

                return json(request, {
                  lease: {
                    did: people.tester.did,
                    expiresAt: leaseUntil,
                    generation: 1,
                    harness: {
                      $type: "sh.mschf.ratking.runtime.lease#pi",
                      sessionId: "desk",
                    },
                    leaseId: "3mxcx45mn7sex",
                  },
                });
              })
            ),
            Match.when("sh.mschf.ratking.mailbox.deliver", () =>
              Effect.succeed(
                json(request, { receipt: { ...receipt, state: "delivered" } })
              )
            ),
            Match.when("sh.mschf.ratking.mailbox.ack", () =>
              Effect.sync(() => {
                expect(forwards.map((forward) => forward.id)).toEqual([X]);
                acknowledgments += 1;
              }).pipe(
                Effect.andThen(Deferred.succeed(acked, true)),
                Effect.as(
                  json(request, { receipt: { ...receipt, state: "acked" } })
                )
              )
            ),
            Match.when("sh.mschf.ratking.runtime.releaseLease", () =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null))
              )
            ),
            Match.when("sh.mschf.ratking.mailbox.send", () =>
              Effect.gen(function* send() {
                if (!Predicate.isTagged(request.body, "Uint8Array")) {
                  return yield* Effect.die("No request body");
                }

                const { envelope } = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(
                    Schema.Struct({ envelope: Defs.EncryptedEnvelope })
                  )
                )(new TextDecoder().decode(request.body.body));

                const accept = json(request, {
                  receipt: {
                    message: {
                      messageId: envelope.aad.messageId,
                      senderDid: envelope.aad.senderDid,
                    },
                    recipientDid: envelope.aad.recipientDid,
                    seq: sends.length + forwards.length + copies.length + 2,
                    state: "accepted",
                  },
                });

                if (envelope.aad.recipientDid !== people.ea.did) {
                  sends.push(envelope);

                  return accept;
                }

                const opened = yield* openAs(people.ea, envelope);

                const copy = Schema.decodeUnknownOption(
                  Schema.fromJsonString(RelayOutbound)
                )(opened.body);

                const forward = Schema.decodeUnknownOption(
                  Schema.fromJsonString(RelayRecord)
                )(opened.body);

                if (Option.isSome(forward)) {
                  forwards.push(forward.value);

                  return accept;
                }

                if (Option.isNone(copy)) {
                  sends.push(envelope);

                  return accept;
                }

                copies.push({ envelope, record: copy.value });

                return yield* Match.value(
                  copyModes.get(copy.value.body) ?? "accept"
                ).pipe(
                  Match.when("accept", () => Effect.succeed(accept)),
                  Match.when("reject", () =>
                    Effect.succeed(
                      json(
                        request,
                        { error: "Forbidden", message: "copy refused" },
                        403
                      )
                    )
                  ),
                  Match.when("stall", () => Effect.never),
                  Match.exhaustive
                );
              })
            ),
            Match.orElse(() =>
              Effect.succeed(json(request, { error: "NotFound" }, 404))
            )
          );
        }).pipe(Effect.orDie)
      );

      const journalState = fs.readFileString(`${state}/relay/tester.json`).pipe(
        Effect.flatMap(
          Schema.decodeEffect(Schema.fromJsonString(RelayJournal))
        ),
        Effect.map(
          (entries) => entries.find((entry) => entry.record.id === X)?.state
        )
      );

      const desk = {
        alive: () => false,
        env: Option.some("tester"),
        pane: Option.none(),
        pid: 1,
        reads: true,
        session: "desk",
      };

      const layer = Layer.effectDiscard(
        Effect.gen(function* seed() {
          const secrets = yield* SecretStore;
          const directory = yield* Directory;
          yield* secrets.add(
            "rat_king_fleet_agent_tester_identity",
            Redacted.make(JSON.stringify(people.tester))
          );

          for (const [name, value] of Object.entries(documents)) {
            yield* directory.record(name, value);
          }
        })
      ).pipe(
        Layer.orDie,
        Layer.provideMerge(
          harness(state, http, [], {
            relays: [
              {
                copyOutbound: original.copyOutbound,
                fallbackMinutes: 10,
                mode: "front",
                name: "tester",
                to: "ea",
              },
            ],
          }).pipe(Layer.provideMerge(socketPort))
        )
      );

      yield* Effect.gen(function* firstRun() {
        const ratking = yield* RatKing;
        const injected: (Inbound | InboundRecord)[] = [];

        yield* ratking.run(desk, (inbound) =>
          Effect.sync(() => {
            injected.push(inbound);
          })
        );

        yield* until(() => forwards.length === 1);
        yield* Deferred.await(acked).pipe(Effect.timeout("20 seconds"));
        expect(forwards.map((forward) => forward.id)).toEqual([X]);
        expect(injected).toEqual([]);

        const context = yield* Effect.context();

        const command = (
          step: typeof Step.Type,
          index: number
        ): AsyncCommand<Model, object> => ({
          check: () => true,
          run: (model) => {
            const operation = Effect.gen(function* runCommand() {
              const before = sends.length;
              const body = `body-${index}`;
              const summary = `summary-${index}`;
              copyModes.set(body, step.copy);

              const replied = step.replyAll
                ? unique(["person", ...original.cc])
                : ["person"];

              const expected: readonly string[] =
                step.action === "reply"
                  ? replied
                  : unique([step.to, ...step.cc]);

              const exit = yield* Match.value(step.action).pipe(
                Match.when("send", () =>
                  ratking
                    .send(step.to, body, {
                      cc: step.cc,
                      encrypt: step.encrypt,
                      summary,
                    })
                    .pipe(
                      Effect.asVoid,
                      Effect.timeout("20 seconds"),
                      Effect.exit
                    )
                ),
                Match.when("ask", () =>
                  Effect.gen(function* askUntilDelivered() {
                    const awaiting = yield* Deferred.make<null>();

                    yield* ratking
                      .ask(step.to, body, "30 seconds", {
                        cc: step.cc,
                        encrypt: step.encrypt,
                        onPhase: (phase) =>
                          SendPhase.$is("AwaitingReply")(phase)
                            ? Deferred.succeed(awaiting, null)
                            : Effect.void,
                        summary,
                        wait: true,
                      })
                      .pipe(
                        Effect.andThen(
                          Effect.die("Model has no reply producer")
                        ),
                        Effect.raceFirst(Deferred.await(awaiting))
                      );
                  }).pipe(Effect.timeout("20 seconds"), Effect.exit)
                ),
                Match.when("reply", () =>
                  ratking
                    .reply(X, body, {
                      encrypt: step.encrypt,
                      replyAll: step.replyAll,
                      summary,
                    })
                    .pipe(
                      Effect.asVoid,
                      Effect.timeout("20 seconds"),
                      Effect.exit
                    )
                ),
                Match.exhaustive
              );

              expect(Exit.isSuccess(exit)).toBe(true);

              const message = sends.slice(before);
              expect(
                message.map((each) => nameOf.get(each.aad.recipientDid))
              ).toEqual(expected);

              if (step.action === "reply" && message[0] !== undefined) {
                const answer = yield* openAs(people.person, message[0]);
                expect(answer.replyTo?.messageId).toBe(X);
              }

              const copied =
                original.copyOutbound &&
                !expected.includes("ea" satisfies NameValue);

              if (copied) {
                const id = message[0]?.aad.messageId;

                assert(id !== undefined, "Expected a primary desk send");

                const findCopy = () =>
                  copies.find(({ record }) => record.id === id);

                model.copyIds.push(id);
                yield* until(() => findCopy() !== undefined);

                const copy = findCopy();

                assert(copy !== undefined, `No outbound copy for ${id}`);

                expect(copy.envelope.suite.aeadId !== 0).toBe(step.encrypt);
                expect(copy.record).toEqual({
                  $type: "sh.mschf.ratking.relay#outbound",
                  body,
                  cc: expected.slice(1),
                  encrypted: step.encrypt,
                  id,
                  kind: step.action === "send" ? "message" : step.action,
                  replyTo: step.action === "reply" ? X : null,
                  summary,
                  thread: step.action === "reply" ? X : id,
                  to: expected[0],
                });
              }

              expectCopies(model.copyIds);

              if (expected.includes("person" satisfies NameValue)) {
                model.open = false;
              }

              expect(yield* journalState).toBe(
                model.open ? "pending" : "handled"
              );
            });

            // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check reuses the test context.
            return Effect.runPromiseWith(context)(operation);
          },
          toString: () => JSON.stringify(step),
        });

        yield* Effect.promise(() =>
          asyncModelRun(
            () => ({ model: firstRunModel, real: {} }),
            [
              command(
                {
                  action: "send",
                  cc: ["carol"],
                  copy: "stall",
                  encrypt: false,
                  replyAll: true,
                  to: "dave",
                },
                -2
              ),
              ...steps.map(command),
              command(
                {
                  action: "reply",
                  cc: [],
                  copy: "reject",
                  encrypt: true,
                  replyAll: true,
                  to: "person",
                },
                -1
              ),
            ]
          )
        );

        yield* Effect.sleep("20 millis");
        expect(forwards).toHaveLength(1);
        expect(injected).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer));

      expectCopies(firstRunModel.copyIds);
      acquired = false;
      restarted = true;

      yield* Effect.gen(function* restartedRun() {
        const ratking = yield* RatKing;
        const injected: (Inbound | InboundRecord)[] = [];

        yield* ratking.run(desk, (inbound) =>
          Effect.sync(() => {
            injected.push(inbound);
          })
        );

        yield* until(() => acquired);
        yield* until(() => acknowledgments === 2);
        expect(forwards).toHaveLength(1);

        const before = sends.length;

        yield* ratking.reply(X, "after restart", { replyAll: false });

        expect(
          sends.slice(before).map((each) => nameOf.get(each.aad.recipientDid))
        ).toEqual(["person"]);
        expect(yield* journalState).toBe("handled");
        expect(injected).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 }, timeout: 120_000 }
);
