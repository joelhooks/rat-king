import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Query from "./query.ts";
import * as Runtime from "./runtime.ts";

export const Backfill = Schema.StructWithRest(
  Schema.Struct({
    backfilledAt: Runtime.lexString({
      format: "datetime",
      type: "string",
    }).pipe(Schema.brand("Lexicon:datetime")),
    did: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type BackfillValue = typeof Backfill.Type;

export const Skip = Schema.StructWithRest(
  Schema.Struct({
    count: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    reason: Runtime.lexString({
      enum: ["retired", "id-mismatch", "private-key", "undecodable"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals([
          "retired",
          "id-mismatch",
          "private-key",
          "undecodable",
        ])
      )
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type SkipValue = typeof Skip.Type;

export const Params = Schema.StructWithRest(
  Schema.Struct({
    cursor: Schema.optionalKey(
      Runtime.lexString({ maxLength: 512, type: "string" })
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(100)
      )
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type ParamsValue = typeof Params.Type;

export const Input = Schema.Undefined;

export type InputValue = typeof Input.Type;

export const Output = Schema.StructWithRest(
  Schema.Struct({
    backfills: Schema.Array(Backfill).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(100)
    ),
    cursor: Schema.optionalKey(
      Runtime.lexString({ maxLength: 512, type: "string" })
    ),
    skipped: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    skippedByReason: Schema.Array(Skip).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(4)
    ),
    total: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type OutputValue = typeof Output.Type;

export const ParamsFromQuery = Schema.StructWithRest(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.FiniteFromString),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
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
] as const;

export type KnownError = (typeof KnownErrors)[number];

export const isKnownError = (value: string): value is KnownError =>
  KnownErrors.some((name) => name === value);

export const Method = {
  defaults: { limit: 100 },
  error: ErrorBody,
  input: Input,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.admin.listDocumentBackfills",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.admin.listDocumentBackfills",
} as const;
