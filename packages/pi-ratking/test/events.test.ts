// @effect-diagnostics asyncFunction:off -- Pi's extension API is the Promise boundary under test.
import { createConnection } from "node:net";

import { createEventBus } from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Send from "@rat-king/lexicon/mailbox.send";
import {
  layer as mailboxLayer,
  ownIdentity,
  prepare,
  RatKingMailbox,
} from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { renewalBytes } from "@rat-king/ratking-client/pass-launcher";
import { LexiconRecord, PayloadJson } from "@rat-king/ratking-client/payload";
import { RelayHandled } from "@rat-king/ratking-client/relay";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import {
  Arbitrary,
  ConfigProvider,
  Clock,
  DateTime,
  Match,
  Redacted,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { keypair } from "../../lexicon/test/pass-helpers.ts";
import { WebSocketPort } from "../../mailbox-client/src/watch.ts";
import { document, identity } from "../../mailbox-client/test/identity.ts";
import { receivedMail } from "../../ratking-client/src/received-mail.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import {
  collectFacts,
  injects,
  ratkingExtension,
  RETIRE_EVENT,
  RETIRE_RESULT_EVENT,
  MESSAGE_EVENT,
  RECORD_EVENT,
  STATUS_EVENT,
  STATUS_RESULT_EVENT,
  SEND_EVENT,
  SEND_RESULT_EVENT,
} from "../src/extension.ts";
import { shownIds } from "../src/pending.ts";
import { missingPeerResponse } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";
import { startSession } from "./start-session.ts";

const idle = async () => {};

const passExchange = (path: string, body: string) =>
  Effect.callback<string, Error>((resume) => {
    const socket = createConnection(path);
    let result = "";
    socket.once("connect", () => {
      socket.write(body);
    });
    socket.on("data", (bytes) => {
      result += bytes.toString("utf-8");
    });
    socket.once("end", () => {
      resume(Effect.succeed(result));
    });
    socket.once("error", (failure) => {
      resume(Effect.fail(failure));
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  });

const fakePi = () => {
  let started: (start: SessionStart) => Promise<void> = idle;

  let ended: () => Promise<void> = idle;

  const pi: PiHost = {
    events: createEventBus(),
    onSessionEnd: (handler) => {
      ended = handler;
    },
    onSessionStart: (handler) => {
      started = handler;
    },
    registerMessageRenderer: () => {},
    registerTool: () => {},
    sendMessage: () => {},
  };

  const start = Effect.promise(async () => {
    await startSession(started, { session: "test-session", warn: () => {} });
  });

  const end = Effect.promise(async () => {
    await ended();
  });

  return { end, pi, start };
};

const PEER = "did:web:peer.agents.example.invalid";

it.live.prop(
  "pass events serve only named desks, start lazily, correlate results and close runs",
  [Arbitrary.schema(Schema.Boolean)],
  ([named]) =>
    Effect.gen(function* passEvents() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "pe-" });

      const Blocked = Schema.Struct({
        desk: Schema.String,
        item: Schema.Struct({
          cid: Schema.String,
          kind: Schema.Literal("blocked"),
          text: Schema.String,
        }),
      });

      const ingested = yield* Deferred.make<
        typeof Blocked.Type,
        Schema.SchemaError
      >();

      const http = HttpClient.make((request) =>
        Effect.gen(function* passHttp() {
          if (
            request.url.endsWith("sh.mschf.ratking.desk.ingest") &&
            Predicate.isTagged(request.body, "Uint8Array")
          ) {
            const item = yield* Schema.decodeEffect(
              Schema.fromJsonString(Blocked)
            )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie);

            expect(request.headers.authorization).toMatch(/^Bearer /u);
            yield* Deferred.succeed(ingested, item);

            return HttpClientResponse.fromWeb(
              request,
              Response.json({ seq: 1, stored: true })
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        })
      );

      const { end, pi, start } = fakePi();
      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts: (session) =>
            Effect.succeed({
              alive: () => false,
              env: named ? Option.some("tester") : Option.none(),
              nameless: !named,
              pane: Option.none(),
              pid: 1,
              reads: false,
              session,
            }),
          layer: harness(home, http).pipe(
            Layer.provideMerge(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home }))
            )
          ),
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      yield* start;

      if (named) {
        const ready = yield* Deferred.make<null>();
        pi.events.on(SEND_RESULT_EVENT, () => {
          Deferred.doneUnsafe(ready, Effect.succeed(null));
        });
        pi.events.emit(SEND_EVENT, {
          body: "readiness",
          requestId: "ready",
          to: "unknown",
        });
        yield* Deferred.await(ready);
      }

      const socket = `${home}/.local/state/ratking/pass/tester.sock`;
      expect(yield* fs.exists(socket)).toBe(false);

      const ResultSchema = Schema.Struct({
        code: Schema.optionalKey(Schema.String),
        env: Schema.optionalKey(
          Schema.Struct({
            RK_PASS_CLAIM: Schema.String,
            RK_PASS_RUN: Schema.String,
            RK_PASS_SOCKET: Schema.String,
          })
        ),
        reason: Schema.optionalKey(Schema.String),
        requestId: Schema.String,
        status: Schema.String,
      });

      const answered = yield* Deferred.make<
        typeof ResultSchema.Type,
        Schema.SchemaError
      >();

      pi.events.on("ratking/pass:start:result", (data) => {
        Deferred.doneUnsafe(
          answered,
          Schema.decodeUnknownEffect(ResultSchema)(data)
        );
      });

      const request = {
        desk: "tester",
        requestId: "pass-start",
        run: "worker:00000000000000000000000000000008",
        scope: ["rk.send.plain"],
        ttl: 2000,
      };

      pi.events.emit("ratking/pass:start", request);
      const result = yield* Deferred.await(answered);
      expect(result.requestId).toBe(request.requestId);
      expect(result.status, result.reason).toBe(
        named ? "started" : "not-delivered"
      );

      if (named) {
        expect(yield* fs.exists(socket)).toBe(true);
        const env = yield* Effect.fromOption(Option.fromNullishOr(result.env));

        for (const index of [0, 1]) {
          const worker = yield* keypair;

          const proof = {
            nonce: `worker-${index}`,
            now: Math.floor((yield* Clock.currentTimeMillis) / 1000),
            run: env.RK_PASS_RUN,
          };

          const response = yield* passExchange(
            socket,
            `${JSON.stringify({ proof: { ...proof, signature: yield* worker.signer.sign(renewalBytes(env.RK_PASS_RUN, worker.did, proof)) }, run: env.RK_PASS_RUN, token: env.RK_PASS_CLAIM, workerDid: worker.did })}\n`
          );

          const decoded = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean }))
          )(response);

          expect(decoded.ok).toBe(index === 0);
        }

        const item = yield* Deferred.await(ingested);
        expect(item.desk).toBe("did:web:tester.agents.example.invalid");
        expect(item.item.text).toContain(env.RK_PASS_RUN);
        expect(item.item.cid).toMatch(/^[0-9a-f]{32}$/u);

        const closed = yield* Deferred.make<
          typeof ResultSchema.Type,
          Schema.SchemaError
        >();

        pi.events.on("ratking/pass:close:result", (data) => {
          Deferred.doneUnsafe(
            closed,
            Schema.decodeUnknownEffect(ResultSchema)(data)
          );
        });
        pi.events.emit("ratking/pass:close", {
          requestId: "pass-close",
          run: request.run,
        });
        expect(yield* Deferred.await(closed)).toEqual({
          requestId: "pass-close",
          status: "closed",
        });
      } else {
        expect(result.code).toBe("NotAttempted");
        expect(yield* fs.exists(socket)).toBe(false);
      }

      yield* end;
      expect(yield* fs.exists(socket)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const Submitted = Schema.fromJsonString(
  Schema.Struct({
    envelope: Schema.Struct({
      aad: Schema.Struct({
        messageId: Schema.String,
        recipientDid: Schema.String,
        senderDid: Schema.String,
      }),
    }),
  })
);

const Result = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    requestId: Schema.String,
    seq: Schema.Number,
    status: Schema.Literal("delivered"),
    to: Schema.String,
  }),
  Schema.Struct({
    code: Schema.String,
    reason: Schema.String,
    requestId: Schema.String,
    status: Schema.Literal("not-delivered"),
  }),
]);

const Case = Schema.Struct({
  body: Schema.String,
  known: Schema.Boolean,
  relayed: Schema.Boolean,
  requestId: Schema.String,
});

it.live.prop(
  "ratking/send answers on ratking/send:result with its requestId: delivered with the mailbox id to a known name, NOT DELIVERED otherwise",
  [Arbitrary.schema(Case)],
  ([sample]) =>
    Effect.gen(function* eventRoundTrip() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const submitted: (typeof Submitted.Type)[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* fakeMailbox() {
          const missing = missingPeerResponse(
            request,
            "did:web:nobody.agents.example.invalid"
          );

          if (missing !== undefined) {
            return HttpClientResponse.fromWeb(request, missing);
          }

          const isSend = request.url.endsWith("sh.mschf.ratking.mailbox.send");

          if (!(isSend && Predicate.isTagged(request.body, "Uint8Array"))) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "MailboxUnavailable" }, { status: 503 })
            );
          }

          const input = yield* Schema.decodeUnknownEffect(Submitted)(
            new TextDecoder().decode(request.body.body)
          ).pipe(Effect.orDie);

          submitted.push(input);

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              receipt: {
                message: {
                  messageId: input.envelope.aad.messageId,
                  senderDid: input.envelope.aad.senderDid,
                },
                recipientDid: input.envelope.aad.recipientDid,
                seq: submitted.length,
                state: "accepted",
              },
            })
          );
        })
      );

      const peer = yield* identity(PEER);
      const peerDocument = yield* document(peer);

      const layer = Layer.effectDiscard(
        Directory.use((directory) =>
          directory.record("peer", peerDocument).pipe(Effect.orDie)
        )
      ).pipe(Layer.provideMerge(harness(state, http)));

      const { end, pi, start } = fakePi();

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts: (session) =>
            Effect.succeed({
              alive: () => false,
              env: Option.some("tester"),
              pane: Option.none(),
              pid: 1,
              session,
            }),
          layer,
          tool: Effect.succeed("ratking"),
        })(pi);
      });

      yield* start;

      const answered = yield* Deferred.make<
        typeof Result.Type,
        Schema.SchemaError
      >();

      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(answered, Schema.decodeUnknownEffect(Result)(data));
      });

      const request = {
        body: sample.body,
        requestId: sample.requestId,
        to: sample.known ? "peer" : "nobody",
      };

      if (sample.relayed) {
        Object.assign(request, {
          replyTo: "3m7x2ka4xv22a",
          replyToDid: PEER,
          thread: "3m7x2ka4xv22a",
        });
      }

      pi.events.emit(SEND_EVENT, request);

      const result = yield* Deferred.await(answered);

      yield* end;

      expect(result.requestId).toBe(sample.requestId);

      if (sample.known) {
        expect(result).toMatchObject({ status: "delivered", to: "peer" });

        expect(submitted.map((each) => each.envelope.aad.recipientDid)).toEqual(
          [PEER]
        );
        expect(result.status === "delivered" && result.id).toBe(
          submitted[0]?.envelope.aad.messageId
        );
      } else {
        expect(result).toMatchObject({
          code: "UnknownName",
          status: "not-delivered",
        });
        expect(submitted).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

const Malformed = Schema.Struct({
  kind: Schema.Literals(["muster", "fyi"]),
  requestId: Schema.String,
});

it.live.prop(
  "a ratking/send that fails decode but carries a requestId is answered at once as NOT DELIVERED, and nothing is sent",
  [Arbitrary.schema(Malformed)],
  ([sample]) =>
    Effect.gen(function* malformedSend() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      let calls = 0;

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          calls += request.url.endsWith("sh.mschf.ratking.mailbox.send")
            ? 1
            : 0;

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        })
      );

      const { end, pi, start } = fakePi();

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts: (session) =>
            Effect.succeed({
              alive: () => false,
              env: Option.some("tester"),
              pane: Option.none(),
              pid: 1,
              session,
            }),
          layer: harness(state, http),
          tool: Effect.succeed("ratking"),
        })(pi);
      });

      yield* start;

      const answered = yield* Deferred.make<
        typeof Result.Type,
        Schema.SchemaError
      >();

      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(answered, Schema.decodeUnknownEffect(Result)(data));
      });

      pi.events.emit(SEND_EVENT, {
        body: "hello",
        kind: sample.kind,
        requestId: sample.requestId,
        to: "peer",
      });

      const result = yield* Deferred.await(answered).pipe(
        Effect.timeout("2 seconds")
      );

      yield* end;

      expect(result).toMatchObject({
        code: "NotAttempted",
        requestId: sample.requestId,
        status: "not-delivered",
      });
      expect(result.status === "not-delivered" && result.reason).toContain(
        "InvalidRequest"
      );
      expect(calls).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.effect.prop(
  "only unsettled non-data messages reach the model; data and settled messages stay on the event bus",
  [
    Arbitrary.schema(Schema.Literals(["message", "ask", "reply", "data"])),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([kind, settled]) =>
    Effect.sync(() => {
      expect(injects({ kind }, settled)).toBe(!settled && kind !== "data");
    })
);

it.live.prop(
  "ratking/retire stops the reader and answers with its requestId; later sends are refused as retired and reach no mailbox",
  [Arbitrary.schema(Schema.String)],
  ([requestId]) =>
    Effect.gen(function* retire() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      let sends = 0;

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          sends += request.url.endsWith("sh.mschf.ratking.mailbox.send")
            ? 1
            : 0;

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        })
      );

      const { end, pi, start } = fakePi();

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts: (session) =>
            Effect.succeed({
              alive: () => false,
              env: Option.some("tester"),
              pane: Option.none(),
              pid: 1,
              session,
            }),
          layer: harness(state, http),
          tool: Effect.succeed("ratking"),
        })(pi);
      });

      yield* start;

      const retired = yield* Deferred.make<unknown>();

      const answered = yield* Deferred.make<
        typeof Result.Type,
        Schema.SchemaError
      >();

      pi.events.on(RETIRE_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(retired, Effect.succeed(data));
      });
      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(answered, Schema.decodeUnknownEffect(Result)(data));
      });

      pi.events.emit(RETIRE_EVENT, { requestId });

      expect(
        yield* Deferred.await(retired).pipe(Effect.timeout("5 seconds"))
      ).toEqual({ requestId, status: "retired" });

      pi.events.emit(SEND_EVENT, {
        body: "hello",
        requestId: "after",
        to: "peer",
      });

      const result = yield* Deferred.await(answered).pipe(
        Effect.timeout("5 seconds")
      );

      yield* end;

      expect(result).toMatchObject({
        requestId: "after",
        status: "not-delivered",
      });
      expect(result.status === "not-delivered" && result.reason).toContain(
        "retired"
      );
      expect(sends).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.effect(
  "a non-interactive Pi ignores the inherited RATKING_NAME and pane, and reads only with RATKING_PRINT_NAME",
  () =>
    Effect.gen(function* printFacts() {
      const inherited = {
        HERDR_PANE_ID: "wCD:p3S",
        RATKING_NAME: "rats-nest/rats-nest-desk",
      };

      const print = yield* collectFacts("s1", undefined, false).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown(inherited))
        )
      );

      expect(print.env).toEqual(Option.none());
      expect(print.pane).toEqual(Option.none());
      expect(print.reads).toBe(false);

      const optedIn = yield* collectFacts("s1", undefined, false).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ...inherited,
              RATKING_PRINT_NAME: "script-probe",
            })
          )
        )
      );

      expect(optedIn.env).toEqual(Option.some("script-probe"));
      expect(optedIn.reads).toBe(true);

      const interactive = yield* collectFacts("s1", undefined, true).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ RATKING_NAME: inherited.RATKING_NAME })
          )
        )
      );

      expect(interactive.env).toEqual(Option.some(inherited.RATKING_NAME));
      expect(interactive.reads).toBe(true);
    })
);

interface RecordLifecycle {
  start: (start: SessionStart) => Promise<void>;
  end: () => Promise<void>;
}

const RECORD_PEER = "did:web:handset.example.invalid";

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

const host = (onSend?: () => void) => {
  let shown: ((id: string) => void) | undefined;

  const lifecycle: RecordLifecycle = {
    end: idle,
    start: idle,
  };

  const messages: unknown[] = [];
  const deliveries: unknown[] = [];

  const pi: PiHost = {
    events: createEventBus(),
    onMessageShown: (handler) => {
      shown = handler;
    },
    onSessionEnd: (handler) => {
      lifecycle.end = handler;
    },
    onSessionStart: (handler) => {
      lifecycle.start = handler;
    },
    registerMessageRenderer: () => {},
    registerTool: () => {},
    sendMessage: (message, delivery) => {
      messages.push(message);
      deliveries.push(delivery);
      onSend?.();
    },
  };

  const display = () => {
    for (const sent of messages) {
      const message = Schema.decodeUnknownSync(
        Schema.Struct({
          customType: Schema.String,
          details: Schema.optionalKey(Schema.Unknown),
        })
      )(sent);

      for (const id of shownIds({ ...message, role: "custom" })) {
        shown?.(id);
      }
    }
  };

  return { deliveries, display, lifecycle, messages, pi };
};

const facts = (session: string) =>
  Effect.succeed({
    alive: () => false,
    env: Option.some("tester"),
    pane: Option.none<string>(),
    pid: 1,
    reads: false,
    session,
  });

it.live.prop(
  "inbound records stay on ratking/record, messages keep their path, and both checkpoint before display ack",
  [
    Arbitrary.schema(
      Schema.Literals([
        "record",
        "agentgraph",
        "agentgraph-data",
        "message",
        "raw",
        "relay",
        "sealed-relay",
        "outbound",
      ])
    ),
    Arbitrary.schema(Schema.String),
  ],
  ([mode, body]) =>
    Effect.gen(function* inbound() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const own = yield* identity("did:web:tester.agents.example.invalid");
      const peer = yield* identity(RECORD_PEER);
      const ownDocument = yield* document(own);
      const peerDocument = yield* document(peer);
      const person = yield* identity("did:web:person.agents.example.invalid");
      const personDocument = yield* document(person);
      const outbound: Defs.EncryptedEnvelopeValue[] = [];

      const relay = mode === "relay" || mode === "sealed-relay";
      const encrypted = mode !== "relay";

      const value = Match.value(mode).pipe(
        Match.when("record", () => ({ $type: "sh.example.desk.answer", body })),
        Match.when("agentgraph", () => ({
          $type: "sh.mschf.agentgraph.outcome",
          checkIn: body,
          gate: "pass",
          outcome: "committed",
          version: "0.1",
        })),
        Match.when("agentgraph-data", () => ({
          body: JSON.stringify({
            $type: "sh.mschf.agentgraph.outcome",
            checkIn: body,
            gate: "pass",
            outcome: "committed",
            version: "0.1",
          }),
          from: "handset",
          kind: "data",
          summary: "Outcome from acme",
        })),
        Match.when("message", () => ({
          $type: "sh.example.extra",
          body,
          from: "handset",
          kind: "message",
        })),
        Match.when("raw", () => ({ $type: 17, body })),
        Match.whenOr("relay", "sealed-relay", () => ({
          $type: "sh.mschf.ratking.relay#message",
          body,
          cc: false,
          did: person.did,
          encrypted,
          expiresAt: "2099-01-01T00:00:00.000Z",
          from: "person",
          id: "3m7x2ka4xv22a",
          kind: "message",
          label: "Yaffle",
          quiet: true,
          replyTo: null,
          summary: "Original summary",
          verified: true,
        })),
        Match.when("outbound", () => ({
          $type: "sh.mschf.ratking.relay#outbound",
          body,
          cc: [],
          encrypted: true,
          id: "3m7x2ka4xv22a",
          kind: "message",
          replyTo: null,
          summary: null,
          thread: "3m7x2ka4xv22a",
          to: "person",
        })),
        Match.exhaustive
      );

      const record = JSON.stringify(value);

      const emptyHttp = HttpClient.make((request) =>
        Effect.die(`Unexpected seal request ${request.url}`)
      );

      const envelope = yield* Effect.gen(function* sealInbound() {
        const client = yield* prepare({
          endpoint: "https://mailbox.example.invalid",
          own: yield* ownIdentity(peer),
          peers: [ownDocument],
          serviceDid: "did:web:mailbox.example.invalid",
        });

        return yield* client.seal(own.did, record, {
          encrypt: encrypted,
          replyTo: yield* Schema.decodeUnknownEffect(
            Schema.toType(Defs.MessageRef)
          )({ messageId: "3m7x2ka4xv22a", senderDid: own.did }),
        });
      }).pipe(
        Effect.scoped,
        Effect.provideService(HttpClient.HttpClient, emptyHttp)
      );

      const receipt = {
        message: { messageId: envelope.aad.messageId, senderDid: RECORD_PEER },
        recipientDid: own.did,
        seq: 1,
        state: "accepted",
      };

      const acked = yield* Deferred.make<boolean>();

      const leaseUntil = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 300_000)
      );

      let acquired = false;

      const http = HttpClient.make((request) =>
        Effect.gen(function* mailbox() {
          const nsid = new URL(request.url).pathname.replace("/xrpc/", "");

          const response = yield* Match.value(nsid).pipe(
            Match.when("sh.mschf.ratking.mailbox.list", () =>
              Effect.succeed({
                events: acquired
                  ? [
                      {
                        $type: "sh.mschf.ratking.defs#messageEvent",
                        envelope,
                        receipt,
                        seq: 1,
                      },
                    ]
                  : [],
                throughSeq: acquired ? 1 : 0,
              })
            ),
            Match.when("sh.mschf.ratking.runtime.acquireLease", () =>
              Effect.sync(() => {
                acquired = true;

                return {
                  lease: {
                    did: own.did,
                    expiresAt: leaseUntil,
                    generation: 1,
                    harness: {
                      $type: "sh.mschf.ratking.runtime.lease#pi",
                      sessionId: "inbound",
                    },
                    leaseId: "3mxcx45mn7sex",
                  },
                };
              })
            ),
            Match.when("sh.mschf.ratking.mailbox.deliver", () =>
              Effect.succeed({ receipt: { ...receipt, state: "delivered" } })
            ),
            Match.when("sh.mschf.ratking.mailbox.ack", () =>
              Effect.gen(function* ack() {
                expect(
                  JSON.parse(
                    yield* fs.readFileString(`${state}/cursors/tester.json`)
                  )
                ).toEqual({ afterSeq: 1 });
                yield* Deferred.succeed(acked, true);

                return { receipt: { ...receipt, state: "acked" } };
              })
            ),
            Match.when("sh.mschf.ratking.runtime.releaseLease", () =>
              Effect.succeed({})
            ),
            Match.when("sh.mschf.ratking.identity.resolveRecipient", () => {
              const name = new URL(request.url).searchParams.get("name") ?? "";

              return Effect.succeed({ chain: [name], name });
            }),
            Match.when("sh.mschf.ratking.mailbox.getPeerDocument", () =>
              Effect.succeed({ document: peerDocument })
            ),
            Match.when("sh.mschf.ratking.mailbox.send", () =>
              Effect.gen(function* sendStaffMail() {
                if (!Predicate.isTagged(request.body, "Uint8Array")) {
                  throw new Error("No request body");
                }

                const input = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(
                    Schema.Struct({ envelope: Defs.EncryptedEnvelope })
                  )
                )(new TextDecoder().decode(request.body.body));

                outbound.push(input.envelope);

                return {
                  receipt: {
                    message: {
                      messageId: input.envelope.aad.messageId,
                      senderDid: input.envelope.aad.senderDid,
                    },
                    recipientDid: input.envelope.aad.recipientDid,
                    seq: outbound.length + 1,
                    state: "accepted",
                  },
                };
              })
            ),
            Match.orElse(() => Effect.die(`Unexpected mailbox request ${nsid}`))
          );

          if (nsid === "sh.mschf.ratking.mailbox.list") {
            const output = yield* Schema.decodeUnknownEffect(
              Schema.toType(List.Output)
            )(response);

            const json = yield* Schema.encodeEffect(
              Schema.fromJsonString(List.Output)
            )(output);

            return HttpClientResponse.fromWeb(
              request,
              new Response(json, {
                headers: { "content-type": "application/json" },
              })
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            nsid === "sh.mschf.ratking.runtime.releaseLease"
              ? new Response(null)
              : Response.json(response)
          );
        }).pipe(Effect.orDie)
      );

      const layer = Layer.effectDiscard(
        Effect.gen(function* seed() {
          const secrets = yield* SecretStore;
          const directory = yield* Directory;
          yield* secrets.add(
            "rat_king_fleet_agent_tester_identity",
            Redacted.make(JSON.stringify(own))
          );
          yield* directory.record("tester", ownDocument);
          yield* directory.record("handset", peerDocument);
          yield* directory.record("person", personDocument);
        })
      ).pipe(
        Layer.orDie,
        Layer.provideMerge(
          harness(state, http, [], {
            relays: [
              {
                fallbackMinutes: 10,
                mode: "front",
                name: "handset",
                to: "tester",
              },
            ],
          }).pipe(Layer.provideMerge(socketPort))
        )
      );

      const taken = yield* Deferred.make<boolean>();

      const { lifecycle, messages, deliveries, pi, display } = host(() => {
        Deferred.doneUnsafe(taken, Effect.succeed(true));
      });

      const records: unknown[] = [];
      const received: unknown[] = [];
      pi.events.on(RECORD_EVENT, (data) => {
        records.push(data);
      });
      pi.events.on(MESSAGE_EVENT, (data) => {
        received.push(data);
      });
      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts: (session) =>
            Effect.map(facts(session), (sessionFacts) => ({
              ...sessionFacts,
              reads: true,
            })),
          layer,
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      yield* Effect.promise(async () => {
        await startSession(lifecycle.start, {
          session: "inbound",
          warn: () => {},
        });
      });
      yield* Deferred.await(taken).pipe(Effect.timeout("5 seconds"));

      display();
      yield* Deferred.await(acked).pipe(Effect.timeout("5 seconds"));

      if (relay) {
        const journal = yield* receivedMail(state, "tester");

        expect(Option.isNone(yield* journal.find("3m7x2ka4xv22a"))).toBe(true);

        const answered = yield* Deferred.make<
          typeof Result.Type,
          Schema.SchemaError
        >();

        const rejected = yield* Deferred.make<
          typeof Result.Type,
          Schema.SchemaError
        >();

        pi.events.on(SEND_RESULT_EVENT, (data) => {
          const result = Schema.decodeUnknownEffect(Result)(data);
          Deferred.doneUnsafe(
            Deferred.isDoneUnsafe(rejected) ? answered : rejected,
            result
          );
        });
        pi.events.emit(SEND_EVENT, {
          body: "answer",
          replyAll: false,
          replyTo: "3m7x2ka4xv22a",
          requestId: "wrong-recipient",
          to: "somebody-else",
        });
        expect(
          yield* Deferred.await(rejected).pipe(Effect.timeout("5 seconds"))
        ).toMatchObject({
          code: "ReplyRecipientMismatch",
          requestId: "wrong-recipient",
          status: "not-delivered",
        });
        expect(outbound).toEqual([]);
        pi.events.emit(SEND_EVENT, {
          body: "answer",
          replyAll: false,
          replyTo: "3m7x2ka4xv22a",
          requestId: "staff-answer",
        });
        expect(
          (yield* Deferred.await(answered).pipe(Effect.timeout("5 seconds")))
            .status
        ).toBe("delivered");
        expect(outbound.map((sent) => sent.aad.recipientDid)).toEqual([
          person.did,
          peer.did,
        ]);
        const [answer, confirmation] = outbound;

        if (answer === undefined || confirmation === undefined) {
          throw new Error("Missing staff answer or confirmation");
        }

        const answerOpened = yield* RatKingMailbox.use((mailbox) =>
          mailbox.open(answer)
        ).pipe(
          Effect.provide(
            mailboxLayer({
              documents: [ownDocument, peerDocument],
              endpoint: "https://mailbox.example.invalid",
              identity: person,
              serviceDid: "did:web:mailbox.example.invalid",
            })
          ),
          Effect.provideService(HttpClient.HttpClient, http)
        );

        expect(answerOpened.replyTo).toEqual({
          messageId: "3m7x2ka4xv22a",
          senderDid: person.did,
        });
        expect(answerOpened.encrypted).toBe(encrypted);
        expect(
          (yield* Schema.decodeEffect(PayloadJson)(answerOpened.body)).thread
        ).toBe("3m7x2ka4xv22a");

        const confirmationOpened = yield* RatKingMailbox.use((mailbox) =>
          mailbox.open(confirmation)
        ).pipe(
          Effect.provide(
            mailboxLayer({
              documents: [ownDocument],
              endpoint: "https://mailbox.example.invalid",
              identity: peer,
              serviceDid: "did:web:mailbox.example.invalid",
            })
          ),
          Effect.provideService(HttpClient.HttpClient, http)
        );

        expect(confirmationOpened.encrypted).toBe(encrypted);
        expect(
          yield* Schema.decodeEffect(Schema.fromJsonString(RelayHandled))(
            confirmationOpened.body
          )
        ).toEqual({
          $type: "sh.mschf.ratking.relay#handled",
          did: person.did,
          id: "3m7x2ka4xv22a",
        });
        expect(records).toEqual([]);
        expect(received[0]).toMatchObject({
          body,
          from: "person",
          id: "3m7x2ka4xv22a",
          label: "Yaffle",
          relay: { name: "handset" },
          summary: "Original summary",
        });
        expect(messages).toHaveLength(1);
        expect(deliveries).toEqual([{ deliverAs: "steer", triggerTurn: true }]);
      }

      yield* Effect.promise(async () => {
        await lifecycle.end();
      });

      if (mode === "outbound") {
        expect(records).toEqual([]);
        expect(received).toEqual([]);
        expect(outbound).toEqual([]);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          details: { sentBy: "handset", to: "person" },
        });
        expect(deliveries).toEqual([{ triggerTurn: false }]);
      } else if (mode === "record" || mode === "agentgraph") {
        expect(records).toEqual([
          {
            did: RECORD_PEER,
            from: "handset",
            id: envelope.aad.messageId,
            record: value,
            replyTo: "3m7x2ka4xv22a",
            verified: true,
          },
        ]);
        expect(received).toEqual([]);

        expect(messages).toHaveLength(1);

        if (mode === "agentgraph") {
          const message = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ content: Schema.String })
          )(messages[0]);

          expect(message.content).toContain(
            "sh.mschf.agentgraph.outcome\n\n```json"
          );
          expect(deliveries).toEqual([
            { deliverAs: "steer", triggerTurn: true },
          ]);
        } else {
          expect(messages[0]).toMatchObject({
            content: `📦 record sh.example.desk.answer from handset (id ${envelope.aad.messageId}), not rendered by this reader`,
          });
          expect(deliveries).toEqual([
            { deliverAs: "followUp", triggerTurn: false },
          ]);
        }
      } else if (mode === "agentgraph-data") {
        expect(records).toEqual([]);
        expect(received).toHaveLength(1);
        expect(messages).toHaveLength(1);

        const message = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ content: Schema.String })
        )(messages[0]);

        expect(message.content).toContain(
          "sh.mschf.agentgraph.outcome\n\n```json"
        );
        expect(message.content).toContain("Outcome from acme");
        expect(deliveries).toEqual([{ deliverAs: "steer", triggerTurn: true }]);
      } else if (!relay) {
        expect(records).toEqual([]);
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          body: mode === "message" ? body : record,
          kind: "message",
          verified: true,
        });
        expect(messages).toHaveLength(1);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 }, timeout: 60_000 }
);

const RecordCase = Schema.StructWithRest(
  Schema.Struct({ $type: Schema.Literal("sh.example.desk.question") }),
  [Schema.Record(Schema.String, Schema.Json)]
);

it.live.prop(
  "event records seal as-is, default to encrypted, and reach a reserved recipient without a secret or configured document",
  [
    Arbitrary.schema(RecordCase),
    Arbitrary.schema(Schema.UndefinedOr(Schema.Boolean)),
  ],
  ([sample, encrypt]) =>
    Effect.gen(function* roundTrip() {
      const record = yield* Schema.decodeEffect(
        Schema.fromJsonString(RecordCase)
      )(yield* Schema.encodeEffect(Schema.fromJsonString(RecordCase))(sample));

      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const peer = yield* identity(RECORD_PEER);
      const peerDocument = yield* document(peer);

      const submitted = yield* Deferred.make<
        typeof Send.Input.Type,
        Schema.SchemaError
      >();

      const lookups: string[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* mailbox() {
          if (
            request.url.includes("sh.mschf.ratking.mailbox.getPeerDocument")
          ) {
            lookups.push(new URL(request.url).searchParams.get("did") ?? "");

            return HttpClientResponse.fromWeb(
              request,
              Response.json({ document: peerDocument })
            );
          }

          if (!Predicate.isTagged(request.body, "Uint8Array")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "MailboxUnavailable" }, { status: 503 })
            );
          }

          const input = yield* Schema.decodeEffect(
            Schema.fromJsonString(Send.Input)
          )(new TextDecoder().decode(request.body.body));

          yield* Deferred.succeed(submitted, input);

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              receipt: {
                message: {
                  messageId: input.envelope.aad.messageId,
                  senderDid: input.envelope.aad.senderDid,
                },
                recipientDid: RECORD_PEER,
                seq: 1,
                state: "accepted",
              },
            })
          );
        }).pipe(Effect.orDie)
      );

      const { lifecycle, pi } = host();

      const layer = harness(state, http, [], {
        reserved: { handset: { aliases: ["pocket"], did: RECORD_PEER } },
      });

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts,
          layer,
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      yield* Effect.promise(async () => {
        await startSession(lifecycle.start, {
          session: "record-send",
          warn: () => {},
        });
      });
      const result = yield* Deferred.make<unknown>();
      pi.events.on(SEND_RESULT_EVENT, (value) => {
        Deferred.doneUnsafe(result, Effect.succeed(value));
      });
      const request = { record, requestId: "record", to: "pocket" };

      if (encrypt !== undefined) {
        Object.assign(request, { encrypt });
      }

      pi.events.emit(SEND_EVENT, request);

      const input = yield* Deferred.await(submitted).pipe(
        Effect.timeout("5 seconds")
      );

      expect(yield* Deferred.await(result)).toMatchObject({
        requestId: "record",
        status: "delivered",
        to: "handset",
      });
      expect(lookups).toEqual([RECORD_PEER]);
      expect(input.envelope.suite.aeadId).toBe(encrypt === false ? 0 : 1);

      const sender = yield* Directory.use((directory) =>
        directory.resolve("tester")
      ).pipe(Effect.provide(layer));

      const opened = yield* Effect.gen(function* decrypt() {
        const client = yield* prepare({
          endpoint: "https://mailbox.example.invalid",
          own: yield* ownIdentity(peer),
          peers: [sender.document],
          serviceDid: "did:web:mailbox.example.invalid",
        });

        return yield* client.open(input.envelope);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HttpClient.HttpClient, http)
      );

      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(LexiconRecord))(
          opened.body
        )
      ).toEqual(record);
      yield* Effect.promise(async () => {
        await lifecycle.end();
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, timeout: 60_000 }
);

it.live.prop(
  "body and record are mutually exclusive and a missing payload is refused without a send",
  [Arbitrary.schema(Schema.Boolean)],
  ([both]) =>
    Effect.gen(function* exclusive() {
      const { pi } = host();
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();

      const http = HttpClient.make((request) =>
        Effect.die(`Unexpected request ${request.url}`)
      );

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts,
          layer: harness(state, http),
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      const answered = yield* Deferred.make<unknown>();
      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(answered, Effect.succeed(data));
      });
      const request = { requestId: "exclusive" };

      if (both) {
        Object.assign(request, {
          body: "hello",
          record: { $type: "sh.example.desk.question" },
        });
      }

      pi.events.emit(SEND_EVENT, request);
      expect(yield* Deferred.await(answered)).toMatchObject({
        code: "NotAttempted",
        requestId: "exclusive",
        status: "not-delivered",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 } }
);

it.live.prop(
  "status answers with its requestId and the current reader state",
  [Arbitrary.schema(Schema.String)],
  ([requestId]) =>
    Effect.gen(function* status() {
      const { lifecycle, pi } = host();
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();

      const http = HttpClient.make((request) =>
        Effect.die(`Unexpected request ${request.url}`)
      );

      const answers = yield* Queue.unbounded<unknown>();
      pi.events.on(STATUS_RESULT_EVENT, (data) => {
        Queue.offerUnsafe(answers, data);
      });
      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts,
          layer: harness(state, http),
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      yield* Effect.promise(async () => {
        await startSession(lifecycle.start, {
          session: "record-status",
          warn: () => {},
        });
      });
      const started = yield* Deferred.make<unknown>();
      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(started, Effect.succeed(data));
      });
      pi.events.emit(SEND_EVENT, {
        body: "not sent",
        requestId: "self",
        to: "tester",
      });

      const expected = {
        did: "did:web:tester.agents.example.invalid",
        name: "tester",
        reader: "send-only",
        requestId,
      };

      const readStatus = Effect.gen(function* readStatus() {
        pi.events.emit(STATUS_EVENT, { requestId });
        const result = yield* Queue.take(answers);

        const reader = Predicate.hasProperty(result, "reader")
          ? result.reader
          : undefined;

        expect(result).toEqual({ ...expected, reader });
        expect(["off", "acquiring", "send-only"]).toContain(reader);

        return reader;
      });

      yield* Effect.gen(function* awaitSettledStatus() {
        yield* Deferred.await(started);

        const settled = yield* readStatus.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("20 millis"),
            until: (reader) => reader === "send-only",
          }),
          Effect.timeout("5 seconds")
        );

        expect(settled).toBe("send-only");
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            await lifecycle.end();
          })
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live.prop(
  "a ratking/send desk record without encrypt is or with encrypt false is refused as DeskRecordNeedsEncrypt before any request; encrypted desk and non-desk records go on to send",
  [Arbitrary.schema(Schema.Literals(["item", "answer", "update"]))],
  ([kind]) =>
    Effect.gen(function* deskOverBus() {
      const { lifecycle, pi } = host();
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const urls: string[] = [];

      const http = HttpClient.make((request) => {
        urls.push(request.url);

        return Effect.die(`Unexpected request ${request.url}`);
      });

      yield* Effect.promise(async () => {
        await ratkingExtension({
          facts,
          layer: harness(state, http),
          tool: Effect.succeed("ratking"),
        })(pi);
      });
      yield* Effect.promise(async () => {
        await startSession(lifecycle.start, {
          session: "desk-over-bus",
          warn: () => {},
        });
      });

      const answers = yield* Queue.unbounded<unknown>();
      pi.events.on(SEND_RESULT_EVENT, (data) => {
        Queue.offerUnsafe(answers, data);
      });
      const record = { $type: `sh.mschf.ratking.desk.${kind}` };

      yield* Effect.gen(function* exchange() {
        const before = urls.length;

        pi.events.emit(SEND_EVENT, {
          record,
          requestId: "plain",
          to: "tester",
        });

        const refused = yield* Queue.take(answers).pipe(
          Effect.timeout("5 seconds")
        );

        expect(refused).toMatchObject({
          code: "NotAttempted",
          requestId: "plain",
          status: "not-delivered",
        });
        expect(JSON.stringify(refused)).toContain("DeskRecordNeedsEncrypt");
        expect(urls.length).toBe(before);

        pi.events.emit(SEND_EVENT, {
          encrypt: false,
          record,
          requestId: "declined",
          to: "tester",
        });

        const declined = yield* Queue.take(answers).pipe(
          Effect.timeout("5 seconds")
        );

        expect(declined).toMatchObject({
          code: "NotAttempted",
          requestId: "declined",
          status: "not-delivered",
        });
        expect(JSON.stringify(declined)).toContain("DeskRecordNeedsEncrypt");
        expect(urls.length).toBe(before);

        for (const [requestId, sent] of [
          ["sealed", { encrypt: true, record }],
          ["other", { record: { $type: "sh.mschf.agentgraph.checkin" } }],
        ] as const) {
          pi.events.emit(SEND_EVENT, { ...sent, requestId, to: "tester" });

          const attempted = yield* Queue.take(answers).pipe(
            Effect.timeout("5 seconds")
          );

          expect(attempted).toMatchObject({
            code: "NotConfigured",
            requestId,
            status: "not-delivered",
          });
          expect(JSON.stringify(attempted)).not.toContain(
            "DeskRecordNeedsEncrypt"
          );
        }
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            await lifecycle.end();
          })
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
