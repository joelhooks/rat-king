import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";

export const errorResponse = (error: XrpcFailure) =>
  Response.json(
    { error: error.error, message: error.message },
    { status: error.status }
  );

export const failure = (error: string, status = 400, message = error) =>
  new XrpcFailure({ error, message, response: { error, message }, status });

const causes = new WeakMap<XrpcFailure, string>();

export const unavailable = (cause: string) => {
  const refusal = failure("MailboxUnavailable", 503);

  causes.set(refusal, cause);

  return refusal;
};

export const unavailableCause = (error: XrpcFailure) =>
  causes.get(error) ?? error.message ?? error.error;
