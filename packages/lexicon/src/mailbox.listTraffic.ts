import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Defs from "./defs.ts";
import * as Query from "./query.ts";
import * as Runtime from "./runtime.ts";

export const CriticalCount = Runtime.lexObject(
  Schema.Struct({
    count: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    day: Schema.String,
    senderDid: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
  })
);

export type CriticalCountValue = typeof CriticalCount.Type;

export const Via = Runtime.lexObject(
  Schema.Struct({
    desk: Runtime.lexString({ maxLength: 256, minLength: 1, type: "string" }),
    deskDid: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    run: Defs.PassRun,
  })
);

export type ViaValue = typeof Via.Type;

export const Entry = Runtime.lexObject(
  Schema.Struct({
    body: Schema.optionalKey(
      Runtime.lexString({
        description:
          "UTF-8 body of a signed plaintext message, verified at admission. Absent for encrypted messages.",
        type: "string",
      })
    ),
    ciphertextSize: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    messageId: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    recipientDid: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    recipientSeq: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    resolvedFrom: Schema.optionalKey(
      Runtime.lexString({
        description:
          "The name the sender addressed, when it resolved to this recipient through a role or a successor.",
        maxLength: 128,
        type: "string",
      })
    ),
    senderDid: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    seq: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    state: Runtime.lexString({
      knownValues: [
        "accepted",
        "queued",
        "delivered",
        "acked",
        "expired",
        "failed",
      ],
      type: "string",
    }),
    time: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    via: Schema.optionalKey(Via),
  })
);

export type EntryValue = typeof Entry.Type;

export const Window = Runtime.lexObject(
  Schema.Struct({
    discardedThrough: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    generation: Runtime.lexString({
      description:
        "All logs currently report legacy. A replacement or rollback can go unnoticed. Readers must not store or rely on this value until unique IDs are available. The existing log keeps legacy permanently; only new logs will get fresh IDs.",
      maxLength: 128,
      minLength: 1,
      type: "string",
    }),
    high: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    oldest: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    start: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Observation time of the first retained step, not a minimum time or a promise about delayed receipts.",
        format: "datetime",
        type: "string",
      }).pipe(Schema.brand("Lexicon:datetime"))
    ),
  })
);

export type WindowValue = typeof Window.Type;

export const Gap = Runtime.lexObject(
  Schema.Struct({
    error: Runtime.lexString({ enum: ["TrafficGap"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["TrafficGap"]))
    ),
    reason: Runtime.lexString({
      description:
        "Readers must stop without advancing the checkpoint, even for an unknown reason.",
      knownValues: ["expired", "generation"],
      type: "string",
    }),
    window: Window,
  })
);

export type GapValue = typeof Gap.Type;

export const Params = Runtime.lexObject(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.String),
    generation: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Implies window=true. Do not save or rely on generation until new logs receive unique IDs.",
        maxLength: 128,
        minLength: 1,
        type: "string",
      })
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(100)
      )
    ),
    window: Schema.optionalKey(Schema.Boolean),
  })
);

export type ParamsValue = typeof Params.Type;

export const Input = Schema.Undefined;

export type InputValue = typeof Input.Type;

export const Output = Runtime.lexObject(
  Schema.Struct({
    criticalCounts: Schema.optionalKey(
      Schema.Array(CriticalCount).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(100)
      )
    ),
    cursor: Schema.String,
    events: Schema.Array(Entry).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(100)
    ),
    window: Schema.optionalKey(Window),
  })
);

export type OutputValue = typeof Output.Type;

export const ParamsFromQuery = Runtime.lexObject(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.String),
    generation: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.FiniteFromString),
    window: Schema.optionalKey(Query.BooleanFromQuery),
  })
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
  "InvalidCursor",
  "TrafficGap",
  "MailboxUnavailable",
] as const;

export type KnownError = (typeof KnownErrors)[number];

export const isKnownError = (value: string): value is KnownError =>
  KnownErrors.some((name) => name === value);

export const Method = {
  defaults: { limit: 50 },
  error: ErrorBody,
  input: Input,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.listTraffic",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.mailbox.listTraffic",
} as const;
