import { Schema } from "effect";

const TokenHealth = Schema.Struct({
  digest: Schema.String,
  failures: Schema.Int.check(Schema.isGreaterThan(0)),
  reason: Schema.String,
  stale: Schema.Boolean,
});

export type TokenHealthValue = typeof TokenHealth.Type;

const Attempt = Schema.Struct({
  admissionSeq: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.Finite,
  messageId: Schema.String,
  token: Schema.optionalKey(TokenHealth),
});

export type PushAttemptValue = typeof Attempt.Type;

export const PushAttempts = Schema.Record(Schema.String, Attempt);

export type PushAttemptsValue = typeof PushAttempts.Type;
