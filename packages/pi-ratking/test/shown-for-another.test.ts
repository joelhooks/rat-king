// @effect-diagnostics asyncFunction:off -- Pi's extension API is the Promise boundary under test.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Reasons } from "@rat-king/ratking-client/attend";
import { Clock, Effect, Layer, Option, Schema } from "effect";
import { expect } from "vitest";

import { digestDetails, ratkingExtension } from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import {
  DIGEST_MESSAGE,
  MAIL_MESSAGE,
  shownAs,
  shownIds,
  shownInHistory,
  WAKE_MESSAGE,
} from "../src/pending.ts";
import type { HistoryEntry } from "../src/pending.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import { startSession } from "./start-session.ts";
import { eventually } from "./watched-clock.ts";

const DROPPED = 201;

type Box = Effect.Success<ReturnType<typeof ackMailbox>>;

const idle = async () => {};

const ignoreShown = (_id: string) => {};

const session = Effect.fn("Test.session")(function* session(
  box: Box,
  history: HistoryEntry[]
) {
  let start: (facts: SessionStart) => Promise<void> = idle;
  let end: () => Promise<void> = idle;
  let shown: (id: string) => void = ignoreShown;
  const clock = yield* Clock.Clock;
  const bodies: string[] = [];

  const pi: PiHost = {
    events: { emit: () => {}, on: () => () => {} },
    onMessageShown: (handler) => {
      shown = handler;
    },
    onSessionEnd: (handler) => {
      end = handler;
    },
    onSessionStart: (handler) => {
      start = handler;
    },
    registerMessageRenderer: () => {},
    registerTool: () => {},
    sendMessage: (message) => {
      bodies.push(JSON.stringify(message.content));

      history.push({
        customType: message.customType,
        details: message.details,
        type: "custom_message",
      });

      for (const id of shownIds({ ...message, role: "custom" })) {
        shown(id);
      }
    },
    shownInSession: () => shownInHistory(history),
  };

  yield* Effect.promise(async () => {
    await ratkingExtension({
      facts: (name) =>
        Effect.succeed({
          alive: () => false,
          env: Option.some("tester"),
          pane: Option.none(),
          pid: 1,
          session: name,
        }),
      layer: Layer.merge(box.layer, Layer.succeed(Clock.Clock, clock)),
      tool: Effect.succeed("ratking"),
    })(pi);
    await startSession(start, {
      isIdle: () => true,
      session: "one",
      warn: () => {},
    });
  });
  yield* eventually("the reader to connect", () => box.connected() > 0);

  const times = (body: string) =>
    bodies.filter((text) => text.includes(body)).length;

  return {
    end: Effect.promise(async () => {
      await end();
    }),
    show: (body: string) => eventually(body, () => times(body) > 0),
    times,
  };
});

it.live(
  "Pi shows a second person's message even when the session already showed its id for someone else, and shows neither again after a restart",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const history: HistoryEntry[] = [];
      const pi = yield* session(box, history);
      const shared = yield* box.add("peer", { body: "first person" });
      yield* pi.show("first person");

      for (let count = 0; count < DROPPED; count += 1) {
        yield* box.add("peer", { body: `mail ${count} end` });
        yield* pi.show(`mail ${count} end`);
      }

      yield* eventually(
        "every acknowledgement",
        () => box.ackedKeys.length === DROPPED + 1
      );

      box.fail((id) => (id === shared ? "refuse" : "none"));
      yield* box.add("other", { body: "second person" }, "sent", shared);
      yield* box.add("peer", { body: "newest mail" });
      yield* pi.show("newest mail");
      yield* pi.show("second person");
      yield* pi.end;

      box.fail(() => "none");
      const later = yield* session(box, history);
      yield* box.redeliver;
      yield* eventually("the second person's acknowledgement", () =>
        box.ackedKeys.includes(`${box.people.other.did} ${shared}`)
      );
      expect(later.times("second person")).toBe(0);
      expect(later.times("first person")).toBe(0);
      yield* later.end;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  90_000
);

const Party = Schema.Struct({
  did: Schema.optionalKey(Schema.Literals(["did:key:a", "did:key:b"])),
  from: Schema.optionalKey(Schema.Literals(["a", "b"])),
});

it.prop(
  "Pi's history says who each message was from, whether it came alone, in a digest or in a wake, sent by Pi itself or through pi-until",
  {
    parties: Schema.Array(Party),
    until: Schema.Boolean,
    way: Schema.Literals(["digest", "message", "record", "wake"]),
  },
  ({ parties, until, way }) => {
    const mails = parties.map((party, index) => ({
      ...party,
      id: `id-${index}`,
    }));

    const held = mails.map((details) => ({
      content: "",
      details,
      id: details.id,
      reason: Reasons.intent({ facts: ["wake"] }),
    }));

    const alone = {
      message: MAIL_MESSAGE,
      record: "ratking_record_notice",
    } as const;

    const receipt = {
      ...digestDetails(held, way === "wake" ? "wake" : "cc"),
      messages: mails,
    };

    const entries: HistoryEntry[] =
      way === "message" || way === "record"
        ? mails.map((details) => ({
            customType: alone[way],
            details,
            type: "custom_message",
          }))
        : [
            {
              customType: way === "wake" ? WAKE_MESSAGE : DIGEST_MESSAGE,
              details: until ? { followUpId: "follow-up", receipt } : receipt,
              type: "custom_message",
            },
          ];

    const shown = shownInHistory(entries);

    for (const { did, from, id } of mails) {
      const known = from === undefined ? {} : { name: from };
      expect(shownAs(shown, id)).toEqual(did === undefined ? known : { did });
    }

    expect(shownAs(shown, "never shown")).toBeUndefined();
  }
);
