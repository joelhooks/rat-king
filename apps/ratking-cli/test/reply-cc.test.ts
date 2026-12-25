import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import {
  ownIdentity,
  PayloadJson,
  prepare,
  RatKingMailbox,
  layer as mailboxLayer,
} from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { Inbox } from "@rat-king/ratking-client/ratking";
import {
  Console,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { runAction } from "../../../packages/pi-ratking/src/tool.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { stdio } from "../../ratking-mcp/test/stdio.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import {
  captured,
  ENDPOINT,
  fakeMailbox,
  people,
  seeded,
  SERVICE,
} from "./fixture.ts";

const didOf = (name: string) => `did:web:${name}.agents.example.invalid`;

const Surface = Schema.Literals(["cli", "mcp", "tool"]);

const Name = Schema.Literals(["extra", "gone", "other", "peer", "tester"]);

const Wake = Schema.Struct({
  envelope: Defs.EncryptedEnvelope,
  woke: Schema.Boolean,
});

const Receipt = Schema.Struct({
  droppedCc: Schema.optionalKey(Schema.Array(Schema.String)),
  recipients: Schema.Array(
    Schema.Struct({
      level: Schema.String,
      name: Schema.String,
      unread: Schema.optionalKey(Schema.String),
    })
  ),
});

const Delivered = Schema.Struct({ delivered: Receipt });

const NINE_HOURS =
  "This name last read mail 9 h ago; 76 quiet messages have arrived since. If it must act today, wake it: send with to: and without quiet.";

const nineHoursBehind = DateTime.now.pipe(
  Effect.map((now) => ({
    lastAckAt: DateTime.formatIso(DateTime.subtract(now, { minutes: 545 })),
    quietWaiting: 76,
  }))
);

it.live.prop(
  "a reply from any surface reaches its thread participants plus every named cc once, wakes only the sender, reports each recipient and how far behind a quiet one is, and may address a cc by name when ccOnPurpose is set",
  [
    Surface,
    Schema.Literals(["peer", "old-peer", "previous"]),
    Schema.Array(Name).check(Schema.isMaxLength(5)),
    Schema.Boolean,
    Schema.Boolean,
    Schema.Boolean,
  ],
  ([surface, to, cc, replyAll, encrypt, ccOnPurpose]) =>
    Effect.gen(function* replyWithCc() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const extra = yield* identity(didOf("extra"));

      const readers = new Map([
        [who.peer.did, who.peer],
        [who.other.did, who.other],
        [extra.did, extra],
      ]);

      const sealed = yield* prepare({
        endpoint: ENDPOINT,
        own: yield* ownIdentity(who.peer),
        peers: [who.testerDocument],
        serviceDid: SERVICE,
      }).pipe(
        Effect.flatMap((client) =>
          client.seal(
            who.tester.did,
            Schema.encodeSync(PayloadJson)({
              body: "question",
              cc: ["other"],
              from: "peer",
              kind: "message",
              to: "tester",
            }),
            { encrypt: false }
          )
        ),
        Effect.provide(FetchHttpClient.layer)
      );

      const id = sealed.aad.messageId;

      const event = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.MessageEvent)
      )({
        $type: "sh.mschf.ratking.defs#messageEvent",
        envelope: sealed,
        receipt: {
          message: { messageId: id, senderDid: who.peer.did },
          recipientDid: who.tester.did,
          seq: 1,
          state: "accepted",
        },
        seq: 1,
      });

      const mailbox = fakeMailbox(
        [{ event, state: "accepted" }],
        undefined,
        undefined,
        {
          behind: new Map([[didOf("extra"), yield* nineHoursBehind]]),
          unregisteredAtAdmission: new Set([didOf("gone")]),
        }
      );

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        {
          reserved: { peer: { aliases: ["old-peer"], did: who.peer.did } },
          secrets: seeded(who),
        }
      );

      yield* Effect.gen(function* contacts() {
        const directory = yield* Directory;
        yield* directory.record("peer", who.peerDocument);
        yield* directory.record("previous", who.peerDocument);
        yield* directory.record("other", who.otherDocument);
        yield* directory.record("extra", yield* document(extra));
        yield* directory.record(
          "gone",
          yield* document(yield* identity(didOf("gone")))
        );
      }).pipe(Effect.provide(wiring));

      const answer = [
        ...(ccOnPurpose ? cc.map((name) => `@${name}`) : []),
        "answer",
      ].join(" ");

      const reply = {
        cc,
        encrypt,
        replyAll,
        replyTo: id,
        ...(ccOnPurpose ? { ccOnPurpose } : undefined),
      };

      const misaddressed = {
        ...reply,
        cc: ["peer"],
        message: "decline",
        replyAll: false,
        to: "other",
      };

      const mismatch =
        "Reply goes to peer, not other. Leave out to: to answer peer, or use send to wake other.";

      const receipt = yield* Match.value(surface).pipe(
        Match.when("cli", () =>
          Effect.gen(function* cli() {
            const rejected = captured();
            const previous = process.exitCode;

            yield* runRatking([
              "reply",
              id,
              "--as",
              "tester",
              "--body",
              misaddressed.message,
              "--to",
              misaddressed.to,
              "--only-sender",
              ...misaddressed.cc.flatMap((name) => ["--cc", name]),
            ]).pipe(
              Effect.provideService(Console.Console, rejected.console),
              Effect.provideService(Wiring, wiring),
              Effect.ensuring(
                Effect.sync(() => {
                  process.exitCode = previous;
                })
              )
            );

            expect(rejected.stderr.join("\n")).toContain(mismatch);

            const out = captured();

            yield* runRatking([
              "reply",
              id,
              "--to",
              to,
              "--as",
              "tester",
              "--body",
              answer,
              "--json",
              ...cc.flatMap((name) => ["--cc", name]),
              ...(encrypt ? ["--encrypt"] : []),
              ...(ccOnPurpose ? ["--cc-on-purpose"] : []),
              ...(replyAll ? [] : ["--only-sender"]),
            ]).pipe(
              Effect.provideService(Console.Console, out.console),
              Effect.provideService(Wiring, wiring)
            );

            const { delivered } = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Delivered)
            )(out.stdout.join("\n"));

            return delivered;
          })
        ),
        Match.when("mcp", () =>
          Effect.gen(function* mcp() {
            const client = yield* stdio("tester");

            expect(
              yield* client.call("reply", {
                ...misaddressed,
                summary: "done",
              })
            ).toMatchObject({
              failed: "ReplyRecipientMismatch",
              why: mismatch,
            });

            const { delivered } = yield* client
              .call("reply", { ...reply, message: answer, summary: "done", to })
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Delivered)));

            return delivered;
          }).pipe(Effect.provide(wiring))
        ),
        Match.when("tool", () =>
          Effect.gen(function* tool() {
            const inbox = yield* Inbox;
            yield* inbox.attach("tester");
            yield* inbox.peek();

            const rejected = yield* runAction("ratking", "1 second", {
              ...misaddressed,
              action: "reply",
            });

            expect(rejected.isError).toBe(true);
            expect(rejected.text).toContain(mismatch);

            const result = yield* runAction("ratking", "1 second", {
              ...reply,
              action: "reply",
              message: answer,
              to,
            });

            expect(result.isError).toBe(false);

            return yield* Schema.decodeUnknownEffect(Receipt)(result.details);
          }).pipe(Effect.provide(wiring))
        ),
        Match.exhaustive
      );

      const wanted = new Set<string>([
        ...(replyAll ? ["other"] : []),
        ...cc.filter((name) => name !== "tester" && name !== "peer"),
      ]);

      const dropped = wanted.delete("gone") ? ["gone"] : [];

      const sends = yield* Effect.forEach(
        mailbox.calls.filter((call) => call.nsid.endsWith(".send")),
        (call) => Schema.decodeUnknownEffect(Wake)(call.body)
      );

      const reached = sends.filter(
        ({ envelope }) => envelope.aad.recipientDid !== didOf("gone")
      );

      expect(
        reached
          .map(({ envelope, woke }) => ({
            did: envelope.aad.recipientDid,
            woke,
          }))
          .toSorted((left, right) => left.did.localeCompare(right.did))
      ).toEqual(
        [
          { did: didOf("peer"), woke: true },
          ...[...wanted].map((name) => ({ did: didOf(name), woke: false })),
        ].toSorted((left, right) => left.did.localeCompare(right.did))
      );
      expect(receipt.recipients[0]).toEqual({ level: "wake", name: "peer" });
      expect(
        new Set(receipt.recipients.slice(1).map((each) => JSON.stringify(each)))
      ).toEqual(
        new Set(
          [...wanted].map((name) =>
            JSON.stringify({
              level: "quiet",
              name,
              ...(name === "extra" ? { unread: NINE_HOURS } : undefined),
            })
          )
        )
      );

      if (surface !== "tool") {
        expect(receipt.droppedCc ?? []).toEqual(dropped);
      }

      for (const { envelope } of reached) {
        const reader = readers.get(envelope.aad.recipientDid);

        if (reader === undefined) {
          throw new Error("Unexpected recipient");
        }

        const opened = yield* RatKingMailbox.use((client) =>
          client.open(envelope)
        ).pipe(
          Effect.provide(
            mailboxLayer({
              documents: [who.testerDocument],
              endpoint: ENDPOINT,
              identity: reader,
              serviceDid: SERVICE,
            }).pipe(Layer.provide(FetchHttpClient.layer))
          )
        );

        expect(envelope.enc[0] !== 0 || envelope.enc.length > 1).toBe(encrypt);
        expect(opened.replyTo?.messageId).toBe(id);
        expect(
          yield* Schema.decodeEffect(PayloadJson)(opened.body)
        ).toMatchObject({ body: answer, kind: "reply", to: "peer" });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 }, timeout: 120_000 }
);

it.live(
  "a quiet send from the command line prints how far behind its reader is",
  () =>
    Effect.gen(function* quietSend() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;

      const mailbox = fakeMailbox([], undefined, undefined, {
        behind: new Map([[who.peer.did, yield* nineHoursBehind]]),
      });

      const out = captured();

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secrets: seeded(who) }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      yield* runRatking([
        "send",
        "--as",
        "tester",
        "--to",
        "peer",
        "--quiet",
        "--summary",
        "hello",
        "--body",
        "hello",
      ]).pipe(
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );

      expect(out.stdout.join("\n").split("\n")).toContain(
        `peer: ${NINE_HOURS}`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
