import * as Subscribe from "@rat-king/lexicon/mailbox.subscribe";
import { Schema } from "effect";
import { createMachine, transition } from "xstate";

export const socketMachine = createMachine({
  context: {},
  id: "mailbox-subscription",
  initial: "awaitingAuth",
  states: {
    authenticated: { on: { close: { target: "closed" } } },
    authenticating: {
      on: { accept: { target: "authenticated" }, close: { target: "closed" } },
    },
    awaitingAuth: {
      on: {
        authenticate: { target: "authenticating" },
        close: { target: "closed" },
      },
    },
    closed: { type: "final" },
  },
});

export const SocketAttachment = Schema.Struct({
  ...Subscribe.Params.schema.fields,
  answeredPingAt: Schema.optionalKey(Schema.Int),
  deadline: Schema.Int,
  state: Schema.Literals([
    "awaitingAuth",
    "authenticating",
    "authenticated",
    "closed",
  ]),
});

export type SocketAttachmentValue = typeof SocketAttachment.Type;

export const socketStep = (
  attachment: SocketAttachmentValue,
  type: "authenticate" | "accept" | "close"
) => {
  const [next] = transition(
    socketMachine,
    socketMachine.resolveState({ context: {}, value: attachment.state }),
    { type }
  );

  return Schema.decodeUnknownSync(SocketAttachment)({
    ...attachment,
    state: next.value,
  });
};

export const socketCodes = {
  auth: 4401,
  stale: 4409,
  timeout: 4408,
  unavailable: 4503,
} as const;

export const pingFrame = JSON.stringify({
  $type: "sh.mschf.ratking.mailbox.subscribe#ping",
});

export const PING_INTERVAL_MS = 10_000;

const socketOpen = 1;

export const sendIfOpen = (
  socket: Pick<WebSocket, "readyState" | "send">,
  text: string
) => {
  if (socket.readyState === socketOpen) {
    socket.send(text);
  }
};
