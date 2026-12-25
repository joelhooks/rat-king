import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Defs from "./defs.ts";
import * as Query from "./query.ts";
import * as Runtime from "./runtime.ts";

export const Message = Runtime.lexObject(
  Schema.Struct({
    admissionSeq: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    envelope: Defs.EncryptedEnvelope,
    receipt: Defs.Receipt,
  })
);

export type MessageValue = typeof Message.Type;

export const Params = Runtime.lexObject(
  Schema.Struct({
    afterSeq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    beforeSeq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    id: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Exact admission ID lookup. Do not combine with a sequence cursor.",
        format: "tid",
        type: "string",
      }).pipe(Schema.brand("Lexicon:tid"))
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(100)
      )
    ),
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
    events: Schema.Array(
      Schema.Union([
        Runtime.lexObject(
          Schema.Struct({
            $type: Schema.Literal("sh.mschf.ratking.defs#messageEvent"),
            admittedAt: Schema.optionalKey(
              Runtime.lexString({
                description:
                  "On pass redelivery, the mailbox's original admission time for checking the pass, not the time of delivery.",
                format: "datetime",
                type: "string",
              }).pipe(Schema.brand("Lexicon:datetime"))
            ),
            envelope: Defs.EncryptedEnvelope,
            previousSeq: Schema.optionalKey(
              Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
              )
            ),
            receipt: Defs.Receipt,
            seq: Schema.Int.check(
              Schema.isGreaterThanOrEqualTo(1),
              Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
            ),
          })
        ),
        Runtime.lexObject(
          Schema.Struct({
            $type: Schema.Literal("sh.mschf.ratking.defs#receiptEvent"),
            previousSeq: Schema.optionalKey(
              Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
              )
            ),
            receipt: Defs.Receipt,
            seq: Schema.Int.check(
              Schema.isGreaterThanOrEqualTo(1),
              Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
            ),
          })
        ),
        Runtime.lexObject(
          Schema.Struct({
            $type: Schema.Literal("sh.mschf.ratking.attention.receipt"),
            operation: Runtime.lexString({
              enum: ["putPreferences", "putStatus"],
              type: "string",
            }).pipe(
              Schema.decodeTo(Schema.Literals(["putPreferences", "putStatus"]))
            ),
            previousSeq: Schema.optionalKey(
              Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
              )
            ),
            seq: Schema.Int.check(
              Schema.isGreaterThanOrEqualTo(1),
              Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
            ),
          })
        ),
        Runtime.TaggedMap.check(
          Schema.makeFilter(
            (value) =>
              ![
                "sh.mschf.ratking.defs#messageEvent",
                "sh.mschf.ratking.defs#receiptEvent",
                "sh.mschf.ratking.attention.receipt",
              ].includes(value.$type),
            { expected: "unknown union tag only" }
          )
        ),
      ])
    ).check(Schema.isMinLength(0), Schema.isMaxLength(100)),
    latestSeq: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    matchedId: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Present when the exact ID lookup ran, even with no matches. The messages array holds one row for each sender who used the ID, in admission order, up to 100.",
        format: "tid",
        type: "string",
      }).pipe(Schema.brand("Lexicon:tid"))
    ),
    messages: Schema.optionalKey(
      Schema.Array(Message).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(100)
      )
    ),
    nextAfterSeq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    nextBeforeSeq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
  })
);

export type OutputValue = typeof Output.Type;

export const ParamsFromQuery = Runtime.lexObject(
  Schema.Struct({
    afterSeq: Schema.optionalKey(Schema.FiniteFromString),
    beforeSeq: Schema.optionalKey(Schema.FiniteFromString),
    id: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.FiniteFromString),
    recipientDid: Schema.String,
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
  "InvalidRequest",
  "AuthRequired",
  "Forbidden",
  "MailboxUnavailable",
  "InvalidCursor",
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
  nsid: "sh.mschf.ratking.mailbox.listPage",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.mailbox.listPage",
} as const;
