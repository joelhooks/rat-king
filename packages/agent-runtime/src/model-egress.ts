/* oxlint-disable typescript/promise-function-async -- Injected fetch returns the host transport's Promise. */
import { Effect, Option, Schema } from "effect";

export class EgressRefused extends Schema.TaggedError<EgressRefused>()(
  "EgressRefused",
  { reason: Schema.String }
) {}

interface Gateway {
  readonly disconnected: () => void;
  readonly signal: AbortSignal | undefined;
  readonly silenceMs: number;
  readonly timeoutMs: number;
}

const unavailable = () =>
  new EgressRefused({ reason: "Model gateway request failed" });

const requestError = Schema.Literals([
  "invalid_request",
  "invalid_request_error",
  "request_error",
  "context_length_exceeded",
  "context_window_exceeded",
  "content_filter",
  "content_policy_violation",
]);

const transientStatus = (status: number) =>
  [401, 403, 404, 408, 429].includes(status) || status >= 500;

const gatewayCode = Schema.Union([
  Schema.Literals([
    "model_not_found",
    "authentication_error",
    "permission_error",
    "rate_limit_exceeded",
    "server_error",
    "overloaded_error",
  ]),
  Schema.String.check(
    Schema.isPattern(/api[_-]?key|credential|unauthorized/iu)
  ),
  Schema.Number.check(Schema.makeFilter(transientStatus)),
  Schema.String.check(Schema.isPattern(/^(?:401|403|404|408|429|5\d\d)$/u)),
]);

const gatewayError = Schema.is(
  Schema.Union([
    Schema.Struct({ code: gatewayCode }),
    Schema.Struct({ type: gatewayCode }),
    Schema.Struct({ status: gatewayCode }),
  ])
);

const finalError = Schema.is(
  Schema.Union([
    Schema.Struct({ code: requestError }),
    Schema.Struct({ type: requestError }),
  ])
);

const withError = Schema.is(Schema.Struct({ error: Schema.Unknown }));

const finish = Schema.is(
  Schema.Struct({
    choices: Schema.Array(
      Schema.Struct({ finish_reason: Schema.String })
    ).check(Schema.isMinLength(1)),
  })
);

const frame = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const classify = (event: string) => {
  const lines = event.split("\n");

  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim();

  const isError = lines.some((line) => /^event:\s*error\s*$/u.test(line));

  if (!isError && (!data || data === "[DONE]")) {
    return "ignore";
  }

  const parsed = frame(data);

  if (Option.isNone(parsed)) {
    return "hold";
  }

  const { value } = parsed;

  if (withError(value) || isError) {
    const error = withError(value) ? value.error : value;

    return finalError(error) && !gatewayError(error) ? "reject" : "hold";
  }

  if (!finish(value)) {
    return "ignore";
  }

  return value.choices.some(
    (choice) =>
      choice.finish_reason === "network_error" ||
      choice.finish_reason === "error"
  )
    ? "hold"
    : "complete";
};

const complete = (text: string) => {
  let done = false;

  for (const event of text.replaceAll(/\r\n?/gu, "\n").split("\n\n")) {
    const result = classify(event);

    if (result === "hold") {
      return false;
    }

    if (result === "reject" || result === "complete") {
      done = true;
    }
  }

  return done;
};

const missingModel = Schema.is(
  Schema.Union([
    Schema.Struct({ code: Schema.Literal("model_not_found") }),
    Schema.Struct({ type: Schema.Literal("model_not_found") }),
  ])
);

const retiredModel = (body: string) => {
  const parsed = frame(body);

  if (Option.isNone(parsed)) {
    return false;
  }

  const { value } = parsed;

  return missingModel(withError(value) ? value.error : value);
};

const finishStream = Effect.fn("Gateway.finishStream")(function* finishStream(
  response: Response,
  silenceMs: number
) {
  if (!response.ok && (response.status < 400 || response.body === null)) {
    return response;
  }

  if (
    (response.ok &&
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "text/event-stream") ||
    response.body === null
  ) {
    return yield* unavailable();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  const next = Effect.gen(function* nextBytes() {
    while (true) {
      const chunk = yield* Effect.tryPromise({
        catch: unavailable,
        try: () => reader.read(),
      });

      if (chunk.done) {
        return Option.none<Uint8Array>();
      }

      const bytes = yield* Schema.decodeUnknownEffect(Schema.Uint8Array)(
        chunk.value
      );

      if (bytes.byteLength > 0) {
        return Option.some(bytes);
      }
    }
  }).pipe(Effect.timeout(silenceMs));

  while (true) {
    const chunk = yield* next;

    if (Option.isNone(chunk)) {
      break;
    }

    const bytes = chunk.value;

    total += bytes.byteLength;

    if (total > 4 * 1024 * 1024) {
      return yield* unavailable();
    }

    text += decoder.decode(bytes, { stream: true });
  }

  text += decoder.decode();

  if (response.ok ? !complete(text) : retiredModel(text)) {
    return yield* unavailable();
  }

  return new Response(text, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
});

const request = Effect.fn("Gateway.request")(function* request(
  outbound: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  silenceMs: number
) {
  const controller = new AbortController();

  const signal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);

  const response = yield* Effect.tryPromise({
    catch: unavailable,
    try: () =>
      outbound(input, {
        ...init,
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal,
      }),
  }).pipe(
    Effect.timeout(silenceMs),
    Effect.tapCause(() =>
      Effect.sync(() => {
        controller.abort();
      })
    )
  );

  if (transientStatus(response.status)) {
    controller.abort();

    return yield* unavailable();
  }

  return yield* finishStream(response, silenceMs).pipe(
    Effect.tapCause(() =>
      Effect.sync(() => {
        controller.abort();
      })
    )
  );
});

export const originFetch = (
  baseUrl: string,
  outbound: typeof fetch,
  charge?: (signal: AbortSignal | undefined) => Promise<never> | undefined,
  gateway?: Gateway
): typeof fetch => {
  const { origin } = new URL(baseUrl);

  return (input, init) => {
    const signal =
      gateway === undefined
        ? (init?.signal ??
          (input instanceof Request ? input.signal : undefined))
        : gateway.signal;

    return Effect.runPromise(
      Effect.gen(function* guardedFetch() {
        const url = yield* Effect.try({
          catch: () =>
            new EgressRefused({ reason: "Invalid model request URL" }),
          try: () => new URL(input instanceof Request ? input.url : input),
        });

        if (
          url.origin !== origin ||
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password
        ) {
          return yield* new EgressRefused({
            reason: "Outbound origin refused",
          });
        }

        const held = charge?.(signal);

        if (held || !gateway) {
          return yield* Effect.tryPromise({
            catch: unavailable,
            try: () => held ?? outbound(input, { ...init, redirect: "error" }),
          });
        }

        return yield* request(outbound, input, init, gateway.silenceMs).pipe(
          Effect.timeout(gateway.timeoutMs),
          Effect.catch(() => {
            gateway.disconnected();

            return Effect.never;
          })
        );
      }),
      signal ? { signal } : {}
    );
  };
};
