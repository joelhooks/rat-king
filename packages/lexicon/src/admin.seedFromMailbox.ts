import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Result = Schema.StructWithRest(
  Schema.Struct({
    did: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    outcome: Runtime.lexString({
      enum: [
        "seeded",
        "present",
        "conflict",
        "retired",
        "noMailboxDocument",
        "invalid",
      ],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals([
          "seeded",
          "present",
          "conflict",
          "retired",
          "noMailboxDocument",
          "invalid",
        ])
      )
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type ResultValue = typeof Result.Type;

export const Params = Schema.Undefined;

export type ParamsValue = typeof Params.Type;

export const Input = Schema.StructWithRest(
  Schema.Struct({
    dids: Schema.Array(
      Runtime.lexString({ format: "did", type: "string" }).pipe(
        Schema.brand("Lexicon:did")
      )
    ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    dryRun: Schema.optionalKey(Schema.Boolean),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type InputValue = typeof Input.Type;

export const Output = Schema.StructWithRest(
  Schema.Struct({
    results: Schema.Array(Result).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(100)
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type OutputValue = typeof Output.Type;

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
  defaults: {},
  error: ErrorBody,
  input: Input,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.admin.seedFromMailbox",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.admin.seedFromMailbox",
} as const;
