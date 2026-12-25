import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { localPending } from "@rat-king/ratking-client/local-asks";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import { Threads, threadsLayer } from "@rat-king/ratking-client/threads";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { fakeMailbox, mail, people, seeded } from "./fixture.ts";

it.live.prop(
  "after restart only a role reply or explicit event reply delivered to the asker clears the ask",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const questions = yield* Effect.forEach([1, 2, 3, 4, 5], (seq) =>
        mail(who, seq, "acked", { body: "question", cc: [], kind: "ask" })
      );

      const [
        role = "",
        event = "",
        unrelated = "",
        followup = "",
        retired = "",
      ] = questions.map((item) => item.event.envelope.aad.messageId);

      const routes = new Map([
        [
          "on-call",
          {
            body: {
              chain: ["on-call", "peer"],
              did: who.peer.did,
              name: "peer",
            },
            status: 200,
          },
        ],
      ]);

      const mailbox = fakeMailbox(questions, undefined, undefined, { routes });
      yield* Effect.gen(function* answer() {
        const directory = yield* Directory;
        yield* directory.record("peer", who.peerDocument);
        yield* directory.record("other", who.otherDocument);
        const inbox = yield* Inbox;
        const client = yield* RatKing;
        const me = yield* inbox.attach("tester");

        const recalled = yield* client.reply(role, "answer", {
          encrypt,
          quiet: true,
          to: "on-call",
        });

        expect(recalled).toMatchObject({
          did: who.peer.did,
          hint: "Sent quietly. If this answers their ask, it won't wake them; send again without quiet if they need it now.",
          recipients: [{ level: "quiet" }],
        });
        yield* client.send("peer", "answer", {
          encrypt,
          replyTo: { messageId: event, senderDid: who.peer.did },
        });
        yield* client.send("other", "side conversation", {
          encrypt,
          replyTo: { messageId: unrelated, senderDid: who.peer.did },
        });

        const back = yield* client.send("peer", "which one?", {
          encrypt,
          kind: "ask",
          replyTo: { messageId: followup, senderDid: who.peer.did },
        });

        expect(back.recipients).toEqual([{ level: "wake", name: "peer" }]);
        routes.set("peer", {
          body: { chain: ["peer", "other"], did: who.other.did, name: "other" },
          status: 200,
        });
        expect(
          (yield* client.reply(retired, "done", { encrypt, to: "peer" })).did
        ).toBe(who.other.did);
        const result = yield* localPending(me, inbox, client);
        expect(result.pending.map((ask) => ask.id).toSorted()).toEqual(
          [unrelated, followup].toSorted()
        );
      }).pipe(
        Effect.provide(
          harness(state, mailbox.http, [], { secrets: seeded(who) })
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.live.prop(
  "a refused reply leaves the ask open; only a verified sender, role or successor can answer it",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.gen(function* replyAddresses() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const routes = new Map<string, { body: Schema.Json; status: number }>();

      const forward = (from: string, name: string, did: string) =>
        routes.set(from, {
          body: { chain: [from, name], did, name },
          status: 200,
        });

      const mailbox = fakeMailbox([], undefined, undefined, { routes });

      const original = "3m7x2ka4xv22a";

      yield* Effect.gen(function* answer() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;
        const threads = yield* Threads;
        yield* directory.record("previous", who.peerDocument);
        yield* directory.record("other", who.otherDocument);
        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            reads: false,
            session: "reply-addresses",
          },
          () => Effect.void
        );
        yield* threads.remember({
          body: "question",
          cc: false,
          did: who.peer.did,
          from: "peer",
          id: original,
          kind: "ask",
          label: Option.none(),
          relay: {
            did: "did:web:router.agents.example.invalid",
            encrypted: false,
            name: "router",
          },
          replyTo: Option.none(),
          summary: Option.none(),
          verified: true,
        });

        const reply = (to: string) =>
          ratking.reply(original, "answer", { encrypt, to });

        expect(yield* reply("other").pipe(Effect.flip)).toMatchObject({
          code: "ReplyRecipientMismatch",
        });

        const file = `${state}/directory.json`;
        const saved = yield* fs.readFileString(file);
        yield* fs.writeFileString(file, "{");
        expect(yield* reply("previous").pipe(Effect.flip)).toMatchObject({
          code: "ReplyRecipientMismatch",
          reason:
            "This reply goes to peer, and Rat King couldn't check whether previous is the same agent. Leave out to: to answer peer.",
        });
        yield* fs.writeFileString(file, saved);
        expect((yield* threads.pending).map((item) => item.id)).toContain(
          original
        );
        expect(mailbox.sends).toHaveLength(0);

        forward("on-call", "previous", who.peer.did);
        forward("retired", "previous", who.peer.did);

        forward(
          "router-role",
          "router",
          "did:web:router.agents.example.invalid"
        );

        const lookups = () =>
          mailbox.calls.filter((call) =>
            call.nsid.endsWith(".resolveRecipient")
          ).length;

        const before = lookups();
        yield* reply("previous");
        expect(lookups() - before).toBe(1);

        for (const name of [
          "peer",
          who.peer.did,
          "on-call",
          "old-alias",
          "router-role",
        ]) {
          expect((yield* reply(name)).to).toBe("previous");
        }

        expect(yield* threads.pending).toEqual([]);
        forward("previous", "other", who.other.did);
        expect((yield* reply("other")).did).toBe(who.other.did);
        expect(
          mailbox.sends.map((envelope) => envelope.aad.recipientDid)
        ).toEqual([
          ...Array.from({ length: 6 }, () => who.peer.did),
          who.other.did,
        ]);
      }).pipe(
        Effect.provide(
          harness(state, mailbox.http, [], {
            reserved: {
              retired: {
                aliases: ["old-alias"],
                did: "did:web:retired.agents.example.invalid",
              },
            },
            secrets: seeded(who),
          }).pipe(Layer.provideMerge(threadsLayer))
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);
