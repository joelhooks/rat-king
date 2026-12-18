// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- Node loopback listener and WHATWG byte-stream boundary.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Effect, Option, Predicate, Schema } from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { SidecarFailure } from "./port.ts";
import { readPrivateFile } from "./private-file.ts";

const MessageRequest = Schema.Struct({
  model: Schema.Literals(["claude-opus-5-5", "claude-haiku-5-5"]),
  stream: Schema.Literal(true),
});

const MessageEvent = Schema.Struct({
  type: Schema.Literals([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
    "ping",
  ]),
});

const bodyOf = async (request: IncomingMessage) => {
  const bytes: Buffer[] = [];
  let size = 0;

  for await (const value of request) {
    const chunk = Schema.decodeUnknownSync(Schema.instanceOf(Buffer))(value);
    size += chunk.length;

    if (size > 4_194_304) {
      throw new Error("Invalid request");
    }

    bytes.push(chunk);
  }

  return Buffer.concat(bytes).toString("utf-8");
};

const containsKey = (value: Schema.Json, key: string): boolean => {
  if (Schema.is(Schema.String)(value)) {
    return value.includes(key);
  }

  if (
    value === null ||
    Predicate.isBoolean(value) ||
    Predicate.isNumber(value)
  ) {
    return false;
  }

  return Object.entries<Schema.Json>(value).some(
    ([name, item]) => name.includes(key) || containsKey(item, key)
  );
};

const relay = async (
  upstream: Response,
  response: ServerResponse,
  key: string
) => {
  if (
    upstream.status !== 200 ||
    upstream.body === null ||
    upstream.headers.get("content-type")?.split(";")[0]?.trim() !==
      "text/event-stream"
  ) {
    await upstream.body?.cancel();
    throw new Error("Messages refused");
  }

  let complete = false;
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const parser = Sse.makeParser(
    (frame) => {
      if (!Predicate.isTagged(frame, "Event") || frame.data.includes(key)) {
        throw new Error("Invalid event");
      }

      const data = Schema.decodeSync(Schema.fromJsonString(Schema.Json))(
        frame.data
      );

      const { type } = Schema.decodeUnknownSync(MessageEvent)(data);

      if (type !== frame.event || complete || containsKey(data, key)) {
        throw new Error("Invalid event");
      }

      if (!response.headersSent) {
        response.writeHead(200, { "content-type": "text/event-stream" });
      }

      response.write(
        `event: ${type}\ndata: ${frame.data.replaceAll("\n", "\ndata: ")}\n\n`
      );
      complete = type === "message_stop";
    },
    { maxEventSize: 4_194_304 }
  );

  let size = 0;

  for await (const chunk of upstream.body) {
    size += chunk.length;

    if (
      size > 8_388_608 ||
      parser.feed(decoder.decode(chunk, { stream: true })) !== undefined
    ) {
      throw new Error("Invalid event");
    }

    if (complete) {
      response.end();

      return;
    }
  }

  throw new Error("Incomplete stream");
};

const forward = async (
  request: IncomingMessage,
  response: ServerResponse,
  baseUrl: string,
  keyFile: string,
  sessions: ReadonlyMap<string, string>
) => {
  const sessionKey = request.headers["x-api-key"];

  if (!Schema.is(Schema.String)(sessionKey)) {
    response.writeHead(403).end();

    return;
  }

  const model = sessions.get(sessionKey);

  if (
    model === undefined ||
    request.method !== "POST" ||
    (request.url !== "/v1/messages" && request.url !== "/v1/messages?beta=true")
  ) {
    response.writeHead(403).end();

    return;
  }

  const body = await bodyOf(request);

  const input = Schema.decodeSync(Schema.fromJsonString(MessageRequest))(body);

  if (input.model !== model) {
    response.writeHead(403).end();

    return;
  }

  const url = new URL(request.url, baseUrl);

  if (url.protocol !== "https:") {
    throw new Error("Invalid endpoint");
  }

  const key = await readPrivateFile(keyFile);
  const beta = request.headers["anthropic-beta"];
  const cancel = new AbortController();
  response.once("close", () => {
    cancel.abort();
  });

  const headers = Schema.is(Schema.String)(beta)
    ? { "anthropic-beta": beta, "anthropic-version": "2023-06-01" }
    : { "anthropic-version": "2023-06-01" };

  const outgoing = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeaders(headers),
    HttpClientRequest.accept("text/event-stream"),
    HttpClientRequest.bodyText(body, "application/json"),
    HttpClientRequest.bearerToken(key)
  );

  await Effect.runPromise(
    Effect.gen(function* send() {
      const client = yield* HttpClient.HttpClient;

      if (sessions.get(sessionKey) !== model) {
        return yield* new SidecarFailure({ reason: "Messages request failed" });
      }

      const upstream = yield* HttpClient.withScope(client).execute(outgoing);
      const web = HttpClientResponse.toWeb(upstream);

      if (Option.isNone(web)) {
        return yield* new SidecarFailure({ reason: "Messages request failed" });
      }

      return yield* Effect.tryPromise({
        catch: () => new SidecarFailure({ reason: "Messages request failed" }),
        try: async () => {
          await relay(web.value, response, key);
        },
      });
    }).pipe(
      Effect.timeout("120 seconds"),
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError(
        () => new SidecarFailure({ reason: "Messages request failed" })
      )
    ),
    { signal: cancel.signal }
  );
};

export const messagesListener = (baseUrl: string, keyFile: string) =>
  Effect.gen(function* listen() {
    const sessions = new Map<string, string>();

    const handle = async (
      request: IncomingMessage,
      response: ServerResponse
    ) => {
      try {
        await forward(request, response, baseUrl, keyFile, sessions);
      } catch {
        if (response.headersSent) {
          response.destroy();

          return;
        }

        response.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message: "Messages request failed",
              type: "invalid_request_error",
            },
            type: "error",
          })
        );
      }
    };

    const server = createServer((request, response) => {
      void handle(request, response);
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sessions.clear();
        server.closeAllConnections();
        server.close();
      })
    );

    const port = yield* Effect.callback<number, SidecarFailure>((resume) => {
      server.once("error", () => {
        resume(
          Effect.fail(
            new SidecarFailure({ reason: "Messages listener failed" })
          )
        );
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();

        if (address === null || Schema.is(Schema.String)(address)) {
          resume(
            Effect.fail(
              new SidecarFailure({ reason: "Messages listener failed" })
            )
          );

          return;
        }

        resume(Effect.succeed(address.port));
      });
    });

    return (model: string) => {
      const token = randomBytes(32).toString("hex");
      sessions.set(token, model);

      return {
        baseUrl: `http://127.0.0.1:${port}`,
        revoke: () => sessions.delete(token),
        token,
      };
    };
  });
