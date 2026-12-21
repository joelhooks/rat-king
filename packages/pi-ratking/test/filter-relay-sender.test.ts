import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as AttentionStatus from "@rat-king/lexicon/attention.status";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import type { LexMap } from "@rat-king/lexicon/runtime";
import { ownIdentity, prepare } from "@rat-king/mailbox-client";
import { filterTrace } from "@rat-king/ratking-client/attend";
import { Directory } from "@rat-king/ratking-client/directory";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import type { Inbound } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import {
  defaultPreferences,
  defaultStatus,
} from "../../mailbox-client/src/attention.ts";
import { WebSocketPort } from "../../mailbox-client/src/watch.ts";
import { document, identity } from "../../mailbox-client/test/identity.ts";
import { runAction } from "../src/tool.ts";
import { harness } from "./harness.ts";

const TaggedMessageEvent = Schema.Struct({
  $type: Schema.Literal("sh.mschf.ratking.defs#messageEvent"),
  ...Defs.MessageEvent.schema.fields,
});

const endpoint = "https://mailbox.example.invalid";

const serviceDid = "did:web:mailbox.example.invalid";

const bridgeDid = "did:web:imessage.mini.agents.example.invalid";

const rules = [
  { id: "joel-texts", match: { from: "imessage/mini" }, route: "wake" },
  { id: "desk-batch", match: { from: "*" }, minutes: 2, route: "digest" },
];

it.live.prop(
  "a text relayed by the bridge, from a DID the receiver's directory does not name, fires the rule naming the bridge, and filter test reports it without writing",
  [Schema.String, Schema.Boolean],
  ([text, payloadDecodes]) =>
    Effect.gen(function* relayProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const bridge = yield* identity(bridgeDid);
      const documents = `${state}/documents.json`;

      yield* fs.writeFileString(
        documents,
        JSON.stringify([
          yield* Schema.encodeEffect(Defs.DidDocument)(yield* document(bridge)),
        ])
      );

      const sockets: EventTarget[] = [];
      const events: (typeof TaggedMessageEvent.Type)[] = [];
      const delivered = yield* Queue.unbounded<Inbound>();
      const live = yield* Deferred.make<boolean>();
      let prefs = { ...defaultPreferences(), rules };
      let puts = 0;

      const socket = Layer.succeed(WebSocketPort, {
        connect: () => {
          const target = new EventTarget();
          sockets.push(target);

          return {
            addEventListener: target.addEventListener.bind(target),
            close: () => {},
            readyState: 1,
            removeEventListener: target.removeEventListener.bind(target),
            send: () => {
              queueMicrotask(() => {
                target.dispatchEvent(
                  new MessageEvent("message", {
                    data: JSON.stringify({ seq: events.length }),
                  })
                );
              });
            },
          };
        },
      });

      const http = HttpClient.make((request) =>
        Effect.gen(function* mailbox() {
          const url = new URL(request.url);
          const nsid = url.pathname.replace("/xrpc/", "");
          let output: LexMap;

          const body = Predicate.isTagged(request.body, "Uint8Array")
            ? new TextDecoder().decode(request.body.body)
            : "{}";

          switch (nsid) {
            case "sh.mschf.ratking.attention.getPreferences": {
              output = { prefs };
              break;
            }

            case "sh.mschf.ratking.attention.putPreferences": {
              puts += 1;
              output = { prefs };
              break;
            }

            case "sh.mschf.ratking.attention.getStatus": {
              output = {
                status: yield* Schema.encodeEffect(AttentionStatus.Main)(
                  defaultStatus()
                ),
              };
              break;
            }

            case "sh.mschf.ratking.runtime.acquireLease": {
              const input = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(
                  Schema.Struct({ did: Schema.String, harness: Schema.Json })
                )
              )(body);

              yield* Deferred.succeed(live, true);
              output = {
                lease: {
                  did: input.did,
                  expiresAt: DateTime.formatIso(
                    DateTime.makeUnsafe(
                      (yield* Clock.currentTimeMillis) + 300_000
                    )
                  ),
                  generation: 1,
                  harness: input.harness,
                  issuedAt: "2026-01-01T00:00:00.000Z",
                  leaseId: "3mxjs56afmy5a",
                },
              };
              break;
            }

            case Page.Method.nsid: {
              const { id: matchedId } = yield* Schema.decodeUnknownEffect(
                Page.Params
              )({
                id: url.searchParams.get("id"),
                recipientDid: url.searchParams.get("recipientDid"),
              });

              output = yield* Schema.encodeEffect(Page.Output)({
                events: [],
                latestSeq: events.length,
                ...(matchedId === undefined ? undefined : { matchedId }),
                messages: events.flatMap(({ envelope, receipt, seq }) =>
                  envelope.aad.messageId === matchedId
                    ? [{ admissionSeq: seq, envelope, receipt }]
                    : []
                ),
              });
              break;
            }

            case "sh.mschf.ratking.mailbox.list": {
              const after = Number(url.searchParams.get("afterSeq") ?? 0);

              output = yield* Schema.encodeEffect(List.Output)({
                events: events.filter((event) => event.seq > after),
                throughSeq: events.length,
              });
              break;
            }

            case "sh.mschf.ratking.mailbox.deliver":
            case "sh.mschf.ratking.mailbox.ack": {
              const event =
                events.find((candidate) =>
                  body.includes(candidate.receipt.message.messageId)
                ) ?? events[0];

              if (event === undefined) {
                return yield* Effect.die("No message to receipt");
              }

              output = {
                receipt: {
                  ...event.receipt,
                  state: nsid.endsWith("ack") ? "acked" : "delivered",
                },
              };
              break;
            }

            default: {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ error: "MailboxUnavailable" }, { status: 503 })
              );
            }
          }

          return HttpClientResponse.fromWeb(request, Response.json(output));
        }).pipe(Effect.orDie)
      );

      yield* Effect.gen(function* proof() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            owner: Option.none(),
            pane: Option.none(),
            pid: 1,
            session: "relay-sender",
          },
          (inbound) =>
            "record" in inbound
              ? Effect.void
              : Queue.offer(delivered, inbound).pipe(Effect.asVoid)
        );
        yield* Deferred.await(live).pipe(Effect.timeout("7 seconds"));

        expect(yield* directory.nameOf(bridgeDid)).toEqual(Option.none());
        const tester = yield* directory.resolve("tester");

        const sending = yield* prepare({
          endpoint,
          own: yield* ownIdentity(bridge),
          peers: [tester.document],
          serviceDid,
        });

        const relay = Effect.fn("relay")(function* relay(seq: number) {
          const envelope = yield* sending.seal(
            tester.did,
            (id) =>
              payloadDecodes
                ? Schema.encodeSync(PayloadJson)({
                    body: text,
                    cc: [],
                    from: "imessage/mini",
                    kind: "message",
                    summary: "iMessage from Joel",
                    thread: id,
                    to: "tester",
                  })
                : `not a payload: ${text}`,
            { encrypt: true }
          );

          events.push(
            yield* Schema.decodeUnknownEffect(
              Schema.toType(TaggedMessageEvent)
            )({
              $type: "sh.mschf.ratking.defs#messageEvent",
              envelope,
              receipt: {
                message: {
                  messageId: envelope.aad.messageId,
                  senderDid: bridgeDid,
                },
                recipientDid: tester.did,
                seq,
                state: "accepted",
              },
              seq,
            })
          );

          for (const target of sockets) {
            target.dispatchEvent(
              new MessageEvent("message", { data: JSON.stringify({ seq }) })
            );
          }

          return yield* Queue.take(delivered).pipe(Effect.timeout("6 seconds"));
        });

        const inbound = yield* relay(1);

        expect(inbound.sender).toBe("imessage/mini");

        const trace = filterTrace(inbound, inbound.levers?.prefs?.rules, 0);

        expect(trace.fired).toBe("joel-texts");
        expect(trace.verdict?._tag).toBe("Now");

        prefs = {
          ...prefs,
          rules: [
            { id: "server-only", match: { from: "nobody" }, route: "hide" },
            ...rules,
          ],
        };

        const tested = yield* runAction("ratking", 1000, {
          action: "filter",
          id: inbound.id,
          op: "test",
        });

        expect(tested.details.error).not.toBe(true);
        expect(tested.text).toContain("sender compared: imessage/mini");
        expect(tested.text).toContain("1. server-only · hide · no match");
        expect(tested.text).toContain("2. joel-texts · wake · match");
        expect(tested.text).toContain(
          "3. desk-batch · digest · match (not reached)"
        );
        expect(tested.text).toContain("verdict: joel-texts fires → wake");
        expect(puts).toBe(0);
        expect(yield* fs.exists(`${state}/filters/hits.json`)).toBe(false);

        const next = yield* relay(2);

        expect(next.levers?.prefs?.rules?.map((rule) => rule.id)).toEqual(
          rules.map((rule) => rule.id)
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            harness(state, http, [], {
              attentionLevers: true,
              documents: [documents],
            }),
            socket
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 30_000 }
);
