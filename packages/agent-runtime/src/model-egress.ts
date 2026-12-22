/* oxlint-disable typescript/promise-function-async -- Injected fetch returns the host transport's Promise. */
import { Effect, Option, Schema } from "effect";

export class EgressRefused extends Schema.TaggedError<EgressRefused>()(
  "EgressRefused",
  { reason: Schema.String }
) {}

interface Gateway {
  readonly disconnected: () => void;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
}

const unavailable = () =>
  new EgressRefused({ reason: "Model gateway request failed" });

const terminal = Schema.is(
  Schema.Union([
    Schema.Struct({ error: Schema.Unknown }),
    Schema.Struct({
      choices: Schema.Array(
        Schema.Struct({ finish_reason: Schema.String })
      ).check(Schema.isMinLength(1)),
    }),
  ])
);

const frame = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const complete = (line: string) => {
  if (!line.startsWith("data:")) {
    return false;
  }

  const data = line.slice(5).trim();

  if (data === "[DONE]") {
    return true;
  }

  const parsed = frame(data);

  return Option.isSome(parsed) && terminal(parsed.value);
};

const finishStream = Effect.fn("Gateway.finishStream")(function* finishStream(
  response: Response
) {
  if (
    !response.ok ||
    response.headers.get("content-type")?.includes("text/event-stream") !==
      true ||
    response.body === null
  ) {
    return response;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  while (true) {
    const chunk = yield* Effect.tryPromise({
      catch: unavailable,
      try: () => reader.read(),
    });

    if (chunk.done) {
      break;
    }

    const bytes = yield* Schema.decodeUnknownEffect(Schema.Uint8Array)(
      chunk.value
    );

    total += bytes.byteLength;

    if (total > 4 * 1024 * 1024) {
      return yield* unavailable();
    }

    text += decoder.decode(bytes, { stream: true });
  }

  text += decoder.decode();

  if (!text.split("\n").some(complete)) {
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
  init: RequestInit | undefined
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
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        controller.abort();
      })
    )
  );

  if ([429, 500, 502, 503, 504].includes(response.status)) {
    controller.abort();

    return yield* unavailable();
  }

  return yield* finishStream(response).pipe(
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

        return yield* request(outbound, input, init).pipe(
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
