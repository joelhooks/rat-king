import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Query from "./query.ts";
import * as Runtime from "./runtime.ts";

export const Lease = Runtime.lexObject(
  Schema.Struct({
    expiresAt: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    generation: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    holder: Schema.String,
    pane: Schema.optionalKey(Schema.String),
  })
);

export type LeaseValue = typeof Lease.Type;

export const Wake = Runtime.lexObject(
  Schema.Struct({
    id: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    recordedAt: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    sender: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    seq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    woke: Schema.Boolean,
  })
);

export type WakeValue = typeof Wake.Type;

export const Params = Runtime.lexObject(
  Schema.Struct({
    name: Runtime.lexString({ maxLength: 128, type: "string" }),
    recipientDid: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
  })
);

export type ParamsValue = typeof Params.Type;

export const Input = Schema.Undefined;

export type InputValue = typeof Input.Type;

export const Output = Runtime.lexObject(
  Schema.Struct({
    complete: Schema.Boolean,
    lastAck: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
    lastTurnStartedAt: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Latest observed working record for the current lease holder.",
        format: "datetime",
        type: "string",
      }).pipe(Schema.brand("Lexicon:datetime"))
    ),
    lease: Schema.optionalKey(Lease),
    newestWaitingAt: Schema.optionalKey(
      Schema.NullOr(
        Runtime.lexString({
          description:
            "Admission time of the last letter in admission order that qualifies for waitingSince, regardless of age. Null when waitingSince is null. This may be earlier than waitingSince if the clock moved backwards.",
          format: "datetime",
          type: "string",
        }).pipe(Schema.brand("Lexicon:datetime"))
      )
    ),
    oldestUndeliveredAt: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
    oldestWake: Schema.optionalKey(Wake),
    oldestWakeSinceAck: Schema.optionalKey(Wake),
    quietUnacked: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    retired: Schema.optionalKey(Schema.Boolean),
    undelivered: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    waitingSince: Schema.optionalKey(
      Schema.NullOr(
        Runtime.lexString({
          description:
            "Admission time of the first unexpired accepted or queued letter in admission order after the highest admission currently delivered, acknowledged or individually listed and still open. Null means no letter qualifies, not that all letters have been read. Older servers may omit either field. Current servers omit both when they cannot establish the boundary or either endpoint time. If letter 2 was delivered and then failed or expired, an older open letter 1 can surface again, causing an early or false warning. Admission sequence decides order even when the clock runs backwards.",
          format: "datetime",
          type: "string",
        }).pipe(Schema.brand("Lexicon:datetime"))
      )
    ),
    wakesSinceAck: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
  })
);

export type OutputValue = typeof Output.Type;

export const ParamsFromQuery = Runtime.lexObject(
  Schema.Struct({ name: Schema.String, recipientDid: Schema.String })
).pipe(Schema.decodeTo(Params));

export const encodeParams = Effect.fn("lexicon.encodeParams")(
  function* encodeParams(params: ParamsValue) {
    return Query.entries(
      yield* Schema.decodeUnknownEffect(Query.Params)(
        yield* Schema.encodeEffect(ParamsFromQuery)(params)
      )
    );
  }
);

export const decodeParams = Effect.fn("lexicon.decodeParams")(
  function* decodeParams(entries: readonly (readonly [string, string])[]) {
    return yield* Schema.decodeUnknownEffect(ParamsFromQuery)(
      Query.parameters(entries)
    );
  }
);

export const ErrorBody = Runtime.XrpcErrorBody;

export type ErrorBodyValue = typeof ErrorBody.Type;

export const KnownErrors = [
  "AuthRequired",
  "Forbidden",
  "MailboxUnavailable",
] as const;

export type KnownError = (typeof KnownErrors)[number];

export const isKnownError = (value: string): value is KnownError =>
  KnownErrors.some((name) => name === value);

export const Method = {
  defaults: {},
  error: ErrorBody,
  input: Input,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.nameHealth",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.mailbox.nameHealth",
} as const;
