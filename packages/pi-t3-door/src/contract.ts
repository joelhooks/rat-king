import { Schema } from "effect";

export const Id = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_:.%~-]{1,512}$/u)
);

export const InboundSchema = Schema.Struct({
  createdAt: Schema.String,
  id: Id,
  kind: Schema.Literals(["root", "follow-up"]),
  runId: Id,
  senderThreadId: Schema.optionalKey(Id),
  text: Schema.String,
  threadId: Id,
});

export type Inbound = typeof InboundSchema.Type;

export const Provenance = Schema.Struct({
  createdAt: Schema.String,
  senderThreadId: Schema.optionalKey(Id),
  source: Schema.Literal("t3"),
  t3MessageId: Id,
  t3ThreadId: Id,
  verified: Schema.Literal(false),
});

export const unverified = (message: Inbound): typeof Provenance.Type => {
  const provenance = Provenance.make({
    createdAt: message.createdAt,
    source: "t3",
    t3MessageId: message.id,
    t3ThreadId: message.threadId,
    verified: false,
  });

  return message.senderThreadId === undefined
    ? provenance
    : Provenance.make({
        ...provenance,
        senderThreadId: message.senderThreadId,
      });
};

export type Authorship = typeof unverified;

export const label = (message: Inbound): string =>
  message.senderThreadId === undefined
    ? `[T3 Code: Switchboard thread · unverified · msg ${message.id}]\n\n${message.text}`
    : `[T3 Code: Switchboard thread · from agent thread ${message.senderThreadId} · unverified · msg ${message.id}]\n\n${message.text}`;

export const maxStoredReplyBytes = 8 * 1024 * 1024 - 4096;

export const replySizeError = `Switchboard reply exceeds the ${maxStoredReplyBytes.toLocaleString("en-US")}-byte JSON limit`;

export const ReplySchema = Schema.TaggedUnion({
  Complete: { entryId: Id, text: Schema.String },
  Interrupted: {},
  TooLarge: {},
});

export type Reply = typeof ReplySchema.Type;

export const Request = Schema.TaggedUnion({
  Abort: { id: Id },
  CountersignUse: {
    action: Schema.String,
    entryId: Id,
    id: Id,
    sessionId: Id,
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    threadId: Id,
  },
  Result: { id: Id },
});

export const SocketReply = Schema.TaggedUnion({
  Accepted: {},
  CountersignAccepted: {},
  Ready: {},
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
