// @effect-diagnostics asyncFunction:off -- Pi session hooks are the Promise boundary.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type { Inbound } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import type { Deliver } from "@rat-king/ratking-client/ratking";
import { projectThread } from "@rat-king/ratking-client/thread-routing";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vitest";

import { MESSAGE_EVENT, ratkingExtension } from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import { harness } from "./harness.ts";
import { startSession } from "./start-session.ts";

const nothing = () => {};

const idle = async () => {};

const noDelivery: Deliver = () => Effect.void;

const Details = Schema.Record(Schema.String, Schema.Unknown);

const Digest = Schema.Struct({ messages: Schema.Array(Details) });

const isDigest = Schema.is(Digest);

const Letter = Schema.Struct({
  encrypted: Schema.Boolean,
  sender: Schema.Literals(["direct", "relay", "router", "stranger"]),
  verified: Schema.Boolean,
});

const Case = Schema.Struct({
  letters: Schema.NonEmptyArray(Letter).check(Schema.isMaxLength(4)),
  way: Schema.Literals(["copy", "quiet", "settled", "waking"]),
});

const FIELDS = [
  "body",
  "canRead",
  "cc",
  "ccNames",
  "did",
  "encrypted",
  "from",
  "id",
  "kind",
  "label",
  "quiet",
  "reason",
  "relay",
  "replyTo",
  "sentBy",
  "settled",
  "summary",
  "thread",
  "to",
  "verified",
  "via",
];

const ROUTER = "did:web:router.example.invalid";

const letterOf = (
  { encrypted, sender, verified }: typeof Letter.Type,
  way: typeof Case.Type.way,
  id: string
): Inbound => {
  const letter: Inbound = {
    body: `body ${id}`,
    cc: way === "copy",
    did: "did:web:sender.example.invalid",
    encrypted,
    from: "sender",
    id,
    kind: "message",
    label: Option.none(),
    quiet: way === "quiet",
    replyTo: Option.none(),
    summary: Option.none(),
    to: "tester",
    verified,
  };

  if (sender === "direct") {
    return letter;
  }

  if (sender === "relay") {
    return { ...letter, relay: { did: ROUTER, encrypted, name: "router" } };
  }

  const forwarded = projectThread(
    {
      relays: [],
      threadRouting: sender === "router" ? [{ name: "router" }] : [],
    },
    "tester",
    {
      did: ROUTER,
      encrypted,
      from: "router",
      id: `forward-${id}`,
      record: {
        $type: "sh.mschf.ratking.thread#message",
        delivery: { quiet: way === "quiet" },
        original: {
          $type: "sh.mschf.ratking.relay#message",
          body: letter.body,
          cc: letter.cc,
          did: letter.did,
          encrypted,
          from: letter.from,
          id,
          kind: "message",
          label: null,
          replyTo: null,
          summary: null,
          to: "router",
          verified,
        },
        thread: "root",
      },
      replyTo: Option.none(),
      verified: true,
    }
  );

  return Option.getOrThrow(forwarded);
};

it.effect.prop(
  "shown mail names the trusted router that delivered it, in the session and in the message event; every other letter keeps exactly the old fields",
  [Case],
  ([{ letters, way }]) =>
    Effect.gen(function* routerDetails() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const announced: (typeof Details.Type)[] = [];
      const shown: (typeof Details.Type)[] = [];
      let start: (session: SessionStart) => Promise<void> = idle;
      let stop: () => Promise<void> = idle;
      let before = nothing;
      let deliver = noDelivery;

      const pi: PiHost = {
        events: {
          emit: (event, payload) => {
            if (event === MESSAGE_EVENT) {
              announced.push(Schema.decodeUnknownSync(Details)(payload));
            }
          },
          on: () => nothing,
        },
        onBeforeAgentStart: (handler) => {
          before = handler;
        },
        onSessionEnd: (handler) => {
          stop = handler;
        },
        onSessionStart: (handler) => {
          start = handler;
        },
        registerMessageRenderer: nothing,
        registerTool: nothing,
        sendMessage: ({ details }) => {
          shown.push(
            ...(isDigest(details)
              ? details.messages
              : [Schema.decodeUnknownSync(Details)(details)])
          );
        },
      };

      const init = ratkingExtension({
        facts: (session) =>
          Effect.succeed({
            alive: () => true,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            reads: true,
            session,
          }),
        layer: Layer.merge(
          harness(
            state,
            HttpClient.make(() => Effect.die("Unexpected HTTP"))
          ),
          Layer.mock(RatKing, {
            run: (_facts, handler) =>
              Effect.sync(() => {
                deliver = handler;
              }),
          })
        ),
        tool: Effect.succeed("ratking"),
      });

      yield* Effect.promise(init.bind(undefined, pi));
      yield* Effect.promise(async () => {
        await startSession(start, {
          isIdle: () => true,
          session: "receiver",
          warn: nothing,
        });
      });
      yield* Effect.addFinalizer(() => Effect.promise(stop));

      const sent = letters.map((letter, index) => ({
        letter,
        mail: letterOf(letter, way, `mail-${index}`),
      }));

      for (const { mail } of sent) {
        yield* deliver(mail, way === "settled");
      }

      before();

      const check = (
        seen: readonly (typeof Details.Type)[],
        extra: readonly string[]
      ) => {
        expect(seen).toHaveLength(sent.length);

        for (const { letter, mail } of sent) {
          const details = seen
            .map((item) => new Map(Object.entries(item)))
            .find((item) => item.get("id") === mail.id);

          const routed = letter.sender === "router";

          expect([...(details?.keys() ?? [])].toSorted()).toEqual(
            [
              ...FIELDS,
              ...extra,
              ...(routed ? ["threadRouter"] : []),
            ].toSorted()
          );
          expect(details?.get("threadRouter")).toEqual(
            routed
              ? { did: ROUTER, encrypted: letter.encrypted, name: "router" }
              : undefined
          );
          expect(details?.get("verified")).toBe(
            letter.sender === "stranger" ? false : letter.verified
          );
          expect(details?.get("relay")).toEqual(
            letter.sender === "relay"
              ? { did: ROUTER, encrypted: letter.encrypted, name: "router" }
              : undefined
          );
        }
      };

      check(shown, way === "settled" ? [] : ["bodyLimit"]);

      if (way === "settled") {
        expect(announced).toEqual([]);
      } else {
        check(announced, []);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 200 } }
);
