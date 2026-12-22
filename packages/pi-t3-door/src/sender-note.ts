import { Schema } from "effect";

const Delivery = Schema.Struct({
  cc: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  recipients: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  sender: Schema.optionalKey(Schema.Struct({ label: Schema.String })),
});

const sentWithoutNote = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

const addressees = (
  name: string,
  list: readonly unknown[] | undefined
): readonly string[] =>
  list === undefined || list.length === 0
    ? []
    : [`${name}: ${JSON.stringify(list)}`];

export const threadSendPrompt = (message: {
  readonly delivery?: unknown;
  readonly senderThreadId: string;
  readonly text: string;
}): string | undefined => {
  if (sentWithoutNote.test(message.text)) {
    return message.text;
  }

  const delivery = message.delivery ?? {};

  if (!Schema.is(Delivery)(delivery)) {
    return undefined;
  }

  const note = [
    `[T3 Code: the agent in T3 thread ${JSON.stringify(message.senderThreadId)} sent this message, not the user.]`,
    ...(delivery.sender === undefined
      ? []
      : [`Sender label: ${JSON.stringify(delivery.sender.label)}`]),
    ...addressees("To", delivery.recipients),
    ...addressees("CC", delivery.cc),
  ].join("\n");

  return message.text === "" ? note : `${note}\n\n${message.text}`;
};
