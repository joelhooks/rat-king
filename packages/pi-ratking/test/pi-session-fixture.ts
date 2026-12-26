// @effect-diagnostics asyncFunction:off -- Pi's extension API is the Promise boundary under test.
import { Clock, Effect, Hash, Layer, Option, Schema } from "effect";
import { constVoid } from "effect/Function";
import { expect } from "vitest";

import { ratkingExtension } from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import { shownIds, shownInHistory } from "../src/pending.ts";
import type { HistoryEntry } from "../src/pending.ts";
import type { ackMailbox } from "./failed-ack-fixture.ts";
import { startSession } from "./start-session.ts";
import { eventually, within } from "./watched-clock.ts";

const idle: () => Promise<void> = async () => {
  await Promise.resolve();
};

type Sent = Parameters<PiHost["sendMessage"]>;

export interface Pi {
  readonly history: HistoryEntry[];
  readonly sent: Sent[];
  crashes: boolean;
}

export const session = Effect.fn("Test.session")(function* session(
  box: Effect.Success<ReturnType<typeof ackMailbox>>,
  real: Pi
) {
  let start: (facts: SessionStart) => Promise<void> = idle;
  let end: () => Promise<void> = idle;
  let turn: () => void = constVoid;
  let rest: (messages: readonly []) => Promise<void> = idle;
  let shown: (id: string) => void = constVoid;

  const clock = yield* Clock.Clock;

  const pi: PiHost = {
    events: { emit: constVoid, on: () => constVoid },
    onAgentEnd: (handler) => {
      rest = handler;
    },
    onBeforeAgentStart: (handler) => {
      turn = handler;
    },
    onMessageShown: (handler) => {
      shown = handler;
    },
    onSessionEnd: (handler) => {
      end = handler;
    },
    onSessionStart: (handler) => {
      start = handler;
    },
    registerMessageRenderer: constVoid,
    registerTool: constVoid,
    sendMessage: (message, delivery) => {
      real.sent.push([message, delivery]);

      if (real.crashes) {
        return;
      }

      real.history.push({
        customType: message.customType,
        details: message.details,
        type: "custom_message",
      });

      for (const id of shownIds({ ...message, role: "custom" })) {
        shown(id);
      }
    },
    shownInSession: () => shownInHistory(real.history),
  };

  const connections = box.connected();

  yield* Effect.promise(async () => {
    await ratkingExtension({
      facts: (name) =>
        Effect.succeed({
          alive: () => false,
          env: Option.some(box.reader),
          pane: Option.none(),
          pid: 1,
          session: name,
        }),
      layer: Layer.merge(box.layer, Layer.succeed(Clock.Clock, clock)),
      tool: Effect.succeed("ratking"),
    })(pi);
    await startSession(start, {
      digestTickMillis: 20,
      isIdle: () => true,
      session: "one",
      warn: constVoid,
    });
  });

  yield* eventually(
    "the reader to connect",
    () => box.connected() > connections
  );

  return {
    end: Effect.promise(async () => {
      await end();
    }),
    turnUntil: (what: string, check: () => boolean) =>
      within(
        what,
        Effect.promise(async () => {
          turn();
          await rest([]);
        }).pipe(
          Effect.andThen(Effect.sleep("2 millis")),
          Effect.repeat({ until: () => Effect.sync(check) })
        )
      ),
  };
});

export const PROJECT = "team";

const record = (value: Record<string, string>) => JSON.stringify(value);

export const addBy = (
  box: Effect.Success<ReturnType<typeof ackMailbox>>,
  way: "copy" | "direct" | "quiet" | "turn" | "wake",
  body: string,
  id?: string
) => {
  switch (way) {
    case "copy": {
      return box.add(
        "peer",
        { body, cc: [box.reader], to: "somebody/else" },
        "sent",
        id
      );
    }

    case "quiet": {
      return box.add("peer", { body, quiet: true }, "sent", id);
    }

    case "turn": {
      return box.add(
        "peer",
        {},
        "sent",
        id,
        record({
          $type: "sh.mschf.agentgraph.turn",
          agent: `${PROJECT}/peer`,
          at: "2027-01-01T00:00:00.000Z",
          reason: body,
          session: "peer",
          state: "blocked",
          turnId: `peer:${Math.abs(Hash.string(body))}`,
          version: "0.1",
        })
      );
    }

    case "wake": {
      return box.add(
        "peer",
        {},
        "sent",
        id,
        record({
          $type: "sh.mschf.agentgraph.wake",
          finishedAt: "2027-01-01T00:00:00.000Z",
          kind: "pane_output",
          label: "a watch",
          source: "herdr_watch",
          startedAt: "2027-01-01T00:00:00.000Z",
          status: "failed",
          text: body,
          watch: body,
        })
      );
    }

    case "direct": {
      return box.add("peer", { body }, "sent", id);
    }

    default: {
      return way satisfies never;
    }
  }
};

export const splitNote = (text: string, note: "⏳" | "📪") => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.startsWith(note));

  if (at === -1) {
    return { note: [], rest: text };
  }

  const length = lines.slice(at).indexOf("");
  const end = length === -1 ? lines.length : at + length;
  const header = lines.slice(0, at);

  expect(header[0]).toMatch(/^(?:\*\*🐀|turn · )/u);
  expect(header.filter((line) => line === "" || line.startsWith("- "))).toEqual(
    []
  );

  return {
    note: lines.slice(at, end),
    rest: [...header, ...lines.slice(end)].join("\n"),
  };
};

export const textOf = (sent: Sent | undefined) =>
  Schema.decodeUnknownSync(Schema.String)(sent?.[0].content);
