import { AgentName } from "@rat-king/mailbox-client/payload";
import { Option, Schema } from "effect";

const AskJson = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.String,
    from: AgentName,
    kind: Schema.Literal("ask"),
    summary: Schema.String,
  })
);

const ReplyJson = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.Literal("yes"),
    from: AgentName,
    kind: Schema.optionalKey(Schema.Literals(["reply", "message"])),
    summary: Schema.optionalKey(Schema.Literal("yes")),
  })
);

const decodeAsk = Schema.decodeOption(AskJson, { onExcessProperty: "error" });

const decodeReply = Schema.decodeOption(ReplyJson, {
  onExcessProperty: "error",
});

const encodeAsk = Schema.encodeSync(AskJson);

const encodeReply = Schema.encodeSync(ReplyJson);

export const matchesAsk = (
  text: string,
  body: string,
  action: string
): boolean =>
  Option.exists(
    decodeAsk(text),
    (mail) =>
      mail.body === body && mail.summary === action && text === encodeAsk(mail)
  );

export const explicitYes = (text: string): boolean =>
  text === "yes" ||
  Option.exists(decodeReply(text), (reply) => text === encodeReply(reply));
