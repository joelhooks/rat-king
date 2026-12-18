/* oxlint-disable typescript/promise-function-async -- Forward the private file reader directly to Effect.tryPromise. */
import { Effect, Option, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { ASTRA, SidecarFailure } from "./port.ts";
import type { ChatRequest, Turn } from "./port.ts";
import { readPrivateFile } from "./private-file.ts";
import type { SdkGateway } from "./sdk-adapter.ts";

const EventType = Schema.Struct({ type: Schema.String });

const Completed = Schema.Struct({
  response: Schema.Struct({
    model: Schema.Literal(ASTRA),
    output: Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("reasoning") }),
        Schema.Struct({
          content: Schema.Array(
            Schema.Struct({
              text: Schema.String,
              type: Schema.Literal("output_text"),
            })
          ),
          role: Schema.Literal("assistant"),
          type: Schema.Literal("message"),
        }),
        Schema.Struct({
          arguments: Schema.String,
          call_id: Schema.String,
          name: Schema.String,
          type: Schema.Literal("function_call"),
        }),
      ])
    ),
    status: Schema.Literal("completed"),
    usage: Schema.Struct({
      input_tokens: Schema.Int,
      output_tokens: Schema.Int,
    }),
  }),
});

const inputItems = (chat: ChatRequest) => {
  const items: object[] = [];

  for (const message of chat.messages) {
    if (message.role === "tool") {
      if (message.tool_call_id === undefined || message.tool_call_id === "") {
        throw new Error("Missing tool ID");
      }

      items.push({
        call_id: message.tool_call_id,
        output: message.content ?? "",
        type: "function_call_output",
      });
    } else {
      if (
        message.content !== null &&
        message.content !== undefined &&
        message.content !== ""
      ) {
        items.push({ content: message.content, role: message.role });
      }

      for (const call of message.tool_calls ?? []) {
        items.push({
          arguments: call.function.arguments,
          call_id: call.id,
          name: call.function.name,
          type: "function_call",
        });
      }
    }
  }

  return items;
};

const completedTurn = (data: string, chat: ChatRequest): Turn | undefined => {
  const event: unknown = JSON.parse(data);
  const { type } = Schema.decodeUnknownSync(EventType)(event);

  if (
    type === "error" ||
    type === "response.failed" ||
    type === "response.incomplete"
  ) {
    throw new Error("Responses request failed");
  }

  if (type !== "response.completed") {
    return undefined;
  }

  const { response } = Schema.decodeUnknownSync(Completed)(event);

  const calls = response.output.flatMap((item) =>
    item.type === "function_call"
      ? [
          {
            function: { arguments: item.arguments, name: item.name },
            id: item.call_id,
            type: "function" as const,
          },
        ]
      : []
  );

  const text = response.output
    .flatMap((item) =>
      item.type === "message" ? item.content.map((part) => part.text) : []
    )
    .join("");

  if (
    (!text && calls.length === 0) ||
    calls.some(
      (call) =>
        !(chat.tools ?? []).some(
          (tool) => tool.function.name === call.function.name
        )
    )
  ) {
    throw new Error("Invalid Responses output");
  }

  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    calls,
    claudePid: undefined,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    text,
  };
};

const refused = () =>
  new SidecarFailure({ reason: "Responses request failed" });

export const astraTurn = (gateway: SdkGateway, chat: ChatRequest) =>
  Effect.gen(function* responses() {
    if (
      gateway.sealed !== true ||
      chat.model !== ASTRA ||
      !gateway.baseUrl.startsWith("https://")
    ) {
      return yield* refused();
    }

    const key = yield* Effect.tryPromise({
      catch: refused,
      try: () => readPrivateFile(gateway.apiKeyFile),
    });

    const input = yield* Effect.try({
      catch: refused,
      try: () => inputItems(chat),
    });

    const client = yield* HttpClient.HttpClient;

    const request = HttpClientRequest.post(
      new URL("/v1/responses", gateway.baseUrl)
    ).pipe(
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.accept("text/event-stream"),
      HttpClientRequest.bodyJsonUnsafe({
        input,
        model: ASTRA,
        store: false,
        stream: true,
        tools: chat.tools?.map((tool) => ({
          type: "function",
          ...tool.function,
        })),
      })
    );

    const response = yield* HttpClient.withScope(client).execute(request);

    if (
      response.status !== 200 ||
      response.headers["content-type"]?.split(";")[0]?.trim() !==
        "text/event-stream"
    ) {
      return yield* refused();
    }

    const result = yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.pipeThroughChannel(Sse.decode({ maxEventSize: 4_194_304 })),
      Stream.mapEffect(
        (event) =>
          Effect.try({
            catch: refused,
            try: () => completedTurn(event.data, chat),
          }),
        { concurrency: 1 }
      ),
      Stream.filter((turn): turn is Turn => turn !== undefined),
      Stream.runHead
    );

    if (Option.isNone(result)) {
      return yield* refused();
    }

    return result.value;
  }).pipe(
    Effect.timeout("120 seconds"),
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.mapError(refused)
  );
