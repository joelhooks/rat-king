import { Schema } from "effect";
import type { Duration } from "effect";

import type { AskOptions, RatKing } from "./ratking.ts";

const Identity = Schema.Struct({ did: Schema.String, name: Schema.String });

export const Whoami = {
  description:
    "Return this bot's name and public DID. Never provisions a missing key.",
  input: Schema.Record(Schema.String, Schema.Never),
  name: "whoami",
  piAction: "status",
  project: ({ did, name }: typeof Identity.Type) => ({ did, name }),
  readOnly: true,
  success: Identity,
} as const;

const timing = Schema.Struct({
  dueBy: Schema.optionalKey(Schema.Finite),
  wait: Schema.optionalKey(Schema.Boolean),
});

export const messageFields = {
  cc: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  ccOnPurpose: Schema.optionalKey(Schema.Boolean),
  encrypt: Schema.optionalKey(Schema.Boolean),
  message: Schema.String,
  quiet: Schema.optionalKey(Schema.Boolean),
  summary: Schema.NonEmptyString,
  to: Schema.NonEmptyString,
};

const ask = (
  client: Pick<typeof RatKing.Service, "ask">,
  to: string,
  message: string,
  options: AskOptions,
  {
    dueBy,
    wait,
  }: {
    readonly dueBy?: AskOptions["dueBy"];
    readonly wait?: AskOptions["wait"];
  },
  timeout: Duration.Input = "10 minutes"
) => {
  const asking: AskOptions = { ...options };

  if (dueBy !== undefined) {
    Object.assign(asking, { dueBy });
  }

  if (wait !== undefined) {
    Object.assign(asking, { wait });
  }

  return client.ask(to, message, timeout, asking);
};

export const Ask = {
  description:
    "Ask asynchronously. Returns immediately; the reply arrives as mail. quiet asks are refused.",
  input: Schema.Struct({
    ...messageFields,
    dueBy: Schema.optionalKey(Schema.Int),
  }),
  invoke: ask,
  name: "ask",
  readOnly: false,
  timing,
} as const;
