import { Schema } from "effect";

export const Id = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_:.%~-]{1,512}$/u)
);

export const InboundSchema = Schema.Struct({
  createdAt: Schema.String,
  id: Id,
  kind: Schema.Literals(["root", "follow-up"]),
  runId: Id,
  text: Schema.String,
  threadId: Id,
});

export type Inbound = typeof InboundSchema.Type;

export const Provenance = Schema.Struct({
  createdAt: Schema.String,
  source: Schema.Literal("t3"),
  t3MessageId: Id,
  t3ThreadId: Id,
  verified: Schema.Literal(false),
});

export const unverified = (message: Inbound): typeof Provenance.Type =>
  Provenance.make({
    createdAt: message.createdAt,
    source: "t3",
    t3MessageId: message.id,
    t3ThreadId: message.threadId,
    verified: false,
  });

export type Authorship = typeof unverified;

export const label = (message: Inbound): string =>
  `[T3 Code: Switchboard thread · unverified · msg ${message.id}]\n\n${message.text}`;

export const ReplySchema = Schema.TaggedUnion({
  Complete: { entryId: Id, text: Schema.String },
  Interrupted: {},
});

export type Reply = typeof ReplySchema.Type;

export const Request = Schema.TaggedUnion({
  Abort: { id: Id },
  Result: { id: Id },
});

export const SocketReply = Schema.TaggedUnion({
  Accepted: {},
  Result: { reply: ReplySchema },
  Unavailable: {},
});

export const DoorConfigSchema = Schema.Struct({
  notBefore: Schema.String,
  piSessionId: Id,
  readTokenFile: Schema.String,
  stateDir: Schema.String,
  t3Origin: Schema.String,
  threadId: Id,
});

export type DoorConfig = typeof DoorConfigSchema.Type;
