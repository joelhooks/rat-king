import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Params = Schema.Undefined;

export type ParamsValue = typeof Params.Type;

export const Input = Runtime.lexObject(
  Schema.Struct({
    did: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    environment: Runtime.lexString({
      enum: ["sandbox", "production"],
      type: "string",
    }).pipe(Schema.decodeTo(Schema.Literals(["sandbox", "production"]))),
    token: Runtime.lexString({ maxLength: 512, minLength: 2, type: "string" }),
  })
);

export type InputValue = typeof Input.Type;

export const Output = Runtime.lexObject(
  Schema.Struct({ registered: Schema.Literal(true) })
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
  nsid: "sh.mschf.ratking.device.register",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.device.register",
} as const;
