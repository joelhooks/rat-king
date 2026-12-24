import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { RatKing } from "@rat-king/ratking-client/ratking";
import { Threads, threadsLayer } from "@rat-king/ratking-client/threads";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { fakeMailbox, people, seeded } from "./fixture.ts";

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
        expect(mailbox.sends.map((mail) => mail.aad.recipientDid)).toEqual([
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
