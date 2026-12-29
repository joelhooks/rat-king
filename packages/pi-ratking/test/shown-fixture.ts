// @effect-diagnostics asyncFunction:off -- Pi session hooks are the Promise boundary.
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import type { Deliver } from "@rat-king/ratking-client/ratking";
import { projectThread } from "@rat-king/ratking-client/thread-routing";
import { Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect";
import { constVoid } from "effect/Function";
import { HttpClient } from "effect/http";

import { MESSAGE_EVENT, ratkingExtension } from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import { harness } from "./harness.ts";
import { startSession } from "./start-session.ts";

const idle = async () => {
  await Promise.resolve();
};

type Renderer = Parameters<PiHost["registerMessageRenderer"]>[1];

const isRenderer = Schema.is(
  Schema.declare((value): value is Renderer => Predicate.isFunction(value))
);

const noDelivery: Deliver = () => Effect.void;

export const Details = Schema.Record(Schema.String, Schema.Unknown);

export type DetailsValue = typeof Details.Type;

const Digest = Schema.Struct({ messages: Schema.Array(Details) });

const isDigest = Schema.is(Digest);

const text = Schema.decodeUnknownSync(Schema.String);

export const ROUTER = "did:web:router.example.invalid";

export const SENDER = "did:web:sender.example.invalid";

export const Letter = Schema.Struct({
  ask: Schema.Boolean,
  encrypted: Schema.Boolean,
  label: Schema.optional(Schema.Literals(["Desk", "🔮 Merlin · Desk"])),
  sealed: Schema.Boolean,
  sender: Schema.Literals(["direct", "relay", "router", "stranger"]),
  verified: Schema.Boolean,
});

export type LetterValue = typeof Letter.Type;

export type Way = "copy" | "quiet" | "settled" | "waking";

export const letterOf = (
  { ask, encrypted, label, sealed, sender, verified }: LetterValue,
  way: Way,
  id: string
): Inbound => {
  const quiet = way === "quiet";
  const copy = way === "copy";
  const kind = ask && !quiet ? "ask" : "message";

  const letter: Inbound = {
    body: `body ${id}`,
    cc: copy,
    copy,
    did: SENDER,
    encrypted,
    from: "sender",
    id,
    kind,
    label: Option.fromNullishOr(label),
    quiet,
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

  return Option.getOrThrow(
    projectThread(
      {
        relays: [],
        threadRouting: sender === "router" ? [{ name: "router" }] : [],
      },
      "tester",
      {
        did: ROUTER,
        encrypted: encrypted || sealed,
        from: "router",
        id: `forward-${id}`,
        record: {
          $type: "sh.mschf.ratking.thread#message",
          delivery: { quiet },
          original: {
            $type: "sh.mschf.ratking.relay#message",
            body: letter.body,
            cc: copy,
            copy,
            did: letter.did,
            encrypted,
            from: letter.from,
            id,
            kind,
            label: label ?? null,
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
    )
  );
};

export interface ShownMessage {
  readonly content: string;
  readonly customType: string;
  readonly details: DetailsValue;
}

export const mailIn = ({ details }: ShownMessage): readonly DetailsValue[] =>
  isDigest(details) ? details.messages : [details];

export const openShown = Effect.fn("Test.openShown")(function* openShown() {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const announced: DetailsValue[] = [];

  const renderers = new Map<string, Renderer>();

  const shown: ShownMessage[] = [];
  let start: (session: SessionStart) => Promise<void> = idle;
  let stop: () => Promise<void> = idle;
  let before = constVoid;
  let handler = noDelivery;

  const pi: PiHost = {
    events: {
      emit: (event, payload) => {
        if (event === MESSAGE_EVENT) {
          announced.push(Schema.decodeUnknownSync(Details)(payload));
        }
      },
      on: () => constVoid,
    },
    onBeforeAgentStart: (listener) => {
      before = listener;
    },
    onSessionEnd: (listener) => {
      stop = listener;
    },
    onSessionStart: (listener) => {
      start = listener;
    },
    registerMessageRenderer: (customType, renderer) => {
      if (isRenderer(renderer)) {
        renderers.set(customType, renderer);
      }
    },
    registerTool: constVoid,
    sendMessage: ({ content, customType, details }) => {
      shown.push({
        content: text(content),
        customType,
        details: Schema.decodeUnknownSync(Details)(details),
      });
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
        run: (_facts, listener) =>
          Effect.sync(() => {
            handler = listener;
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
      warn: constVoid,
    });
  });
  yield* Effect.addFinalizer(() => Effect.promise(stop));

  return {
    announced,
    deliver: (inbound: Inbound | InboundRecord, settled: boolean) =>
      handler(inbound, settled),
    draw: (message: ShownMessage, theme: Theme, width: number) =>
      renderers
        .get(message.customType)?.(
          { ...message, display: true, role: "custom", timestamp: 0 },
          { expanded: false, outputPad: 0 },
          theme
        )
        ?.render(width) ?? [],
    shown,
    startTurn: () => {
      before();
    },
  };
});
