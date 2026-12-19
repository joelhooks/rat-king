import { createServer } from "node:http2";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";

import { it } from "@effect/vitest";
import * as Push from "@rat-king/lexicon/device.pendingPush";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { cryptoOperation } from "../../../packages/envelope/src/webcrypto.ts";
import { apnsSender } from "../../../stacks/nest/alarm-apns.ts";

type Handler = (
  request: Http2ServerRequest,
  response: Http2ServerResponse
) => void;

interface Route {
  current: Handler;
}

const deviceToken = "a1b2".repeat(16);

const apnsId = "0E9B5A3C-4A1F-4C1B-9F59-2A2D7A3B4C5D";

const credential = Effect.gen(function* credential() {
  const generated = yield* cryptoOperation(
    crypto.subtle.generateKey.bind(
      crypto.subtle,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    )
  );

  const der = yield* cryptoOperation(
    crypto.subtle.exportKey.bind(
      crypto.subtle,
      "pkcs8",
      "privateKey" in generated ? generated.privateKey : generated
    )
  );

  if (!(der instanceof ArrayBuffer)) {
    return yield* Effect.die(new Error("pkcs8 export returned a JWK"));
  }

  return JSON.stringify({
    bundleId: "example.invalid.ratking",
    keyId: "ABCDE12345",
    privateKey: btoa(String.fromCodePoint(...new Uint8Array(der))),
    teamId: "FGHIJ67890",
  });
}).pipe(Effect.orDie);

const Address = Schema.Struct({ port: Schema.Int });

const server = (route: Route) =>
  Effect.acquireRelease(
    Effect.callback<{ close: () => void; port: number }, Schema.SchemaError>(
      (resume) => {
        const listener = createServer((request, response) => {
          route.current(request, response);
        });

        listener.listen(0, "127.0.0.1", () => {
          resume(
            Schema.decodeUnknownEffect(Address)(listener.address()).pipe(
              Effect.map(({ port }) => ({
                close: () => {
                  listener.close();
                },
                port,
              }))
            )
          );
        });
      }
    ),
    ({ close }) => Effect.sync(close)
  );

const notice = (environment: "sandbox" | "production") =>
  Schema.decodeUnknownEffect(Push.Notice)({
    admissionSeq: 7,
    body: "New sealed message",
    environment,
    messageId: "2222222222222",
    title: "Rat King",
    token: deviceToken,
  });

const senderAt = Effect.fn("test.senderAt")(function* senderAt(port: number) {
  const origin = `http://127.0.0.1:${port}`;

  const send = yield* apnsSender(yield* credential, {
    production: origin,
    sandbox: origin,
  });

  if (send === null) {
    return yield* Effect.die(new Error("the fixture credential was refused"));
  }

  return send;
});

const answer =
  (status: number, headers: Record<string, string>, body: string): Handler =>
  (request, response) => {
    request.resume();
    response.writeHead(status, headers);
    response.end(body);
  };

it.effect.prop(
  "a refused push carries APNs status, reason, apns-id and environment, and never the device token or provider JWT",
  {
    environment: Schema.Literals(["sandbox", "production"]),
    reason: Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,64}$/u)),
    status: Schema.Literals([400, 403, 404, 405, 410, 413, 429, 500, 503]),
    withId: Schema.Boolean,
  },
  ({ environment, reason, status, withId }) =>
    Effect.gen(function* refused() {
      const seen = { authorization: "", path: "" };

      const route: Route = {
        current: (request, response) => {
          seen.authorization = String(request.headers.authorization);
          seen.path = String(request.headers[":path"]);
          answer(
            status,
            withId ? { "apns-id": apnsId } : {},
            JSON.stringify({ reason })
          )(request, response);
        },
      };

      const { port } = yield* server(route);
      const send = yield* senderAt(port);
      const outcome = yield* send(yield* notice(environment));

      expect(seen.path).toBe(`/3/device/${deviceToken}`);
      expect(outcome).toStrictEqual({
        cause: {
          apnsId: withId ? apnsId : undefined,
          environment,
          reason,
          status,
        },
        sent: false,
      });

      const logged = JSON.stringify(outcome);

      expect(logged).not.toContain(deviceToken);
      expect(logged).not.toContain(seen.authorization.slice(7));
    }),
  { arbitrary: { runs: 20 } }
);

it.effect("an accepted push is sent and keeps its apns-id", () =>
  Effect.gen(function* accepted() {
    const { port } = yield* server({
      current: answer(200, { "apns-id": apnsId }, ""),
    });

    const send = yield* senderAt(port);

    expect(yield* send(yield* notice("production"))).toStrictEqual({
      apnsId,
      sent: true,
    });
  })
);

it.effect(
  "an APNs body that is not a plain reason is reported as Unrecognized, so an echoed token never reaches the log",
  () =>
    Effect.gen(function* echoed() {
      const { port } = yield* server({
        current: answer(
          400,
          {},
          JSON.stringify({ reason: `Bad ${deviceToken}` })
        ),
      });

      const send = yield* senderAt(port);

      expect(yield* send(yield* notice("sandbox"))).toStrictEqual({
        cause: {
          apnsId: undefined,
          environment: "sandbox",
          reason: "Unrecognized",
          status: 400,
        },
        sent: false,
      });
    })
);

it.effect("a refused connection reports its transport code", () =>
  Effect.gen(function* refusedConnection() {
    const { port } = yield* Effect.scoped(
      server({ current: answer(200, {}, "") })
    );

    const send = yield* senderAt(port);

    expect(yield* send(yield* notice("production"))).toStrictEqual({
      cause: { environment: "production", transport: "ECONNREFUSED" },
      sent: false,
    });
  })
);

it.effect(
  "a stream reset before any response reports the stream error code",
  () =>
    Effect.gen(function* reset() {
      const { port } = yield* server({
        current: (request) => {
          request.stream.close(2);
        },
      });

      const send = yield* senderAt(port);

      expect(yield* send(yield* notice("sandbox"))).toStrictEqual({
        cause: { environment: "sandbox", transport: "ERR_HTTP2_STREAM_ERROR" },
        sent: false,
      });
    })
);

it.effect("a stream closed cleanly before any response reports closed", () =>
  Effect.gen(function* closed() {
    const { port } = yield* server({
      current: (request) => {
        request.stream.close(0);
      },
    });

    const send = yield* senderAt(port);

    expect(yield* send(yield* notice("production"))).toStrictEqual({
      cause: { environment: "production", transport: "closed" },
      sent: false,
    });
  })
);

it.effect("a push with no answer in five seconds reports timeout", () =>
  Effect.gen(function* silent() {
    const { port } = yield* server({
      current: (request) => {
        request.resume();
      },
    });

    const send = yield* senderAt(port);

    const fiber = yield* Effect.forkChild(send(yield* notice("sandbox")), {
      startImmediately: true,
    });

    yield* TestClock.adjust("5 seconds");

    expect(yield* Fiber.join(fiber)).toStrictEqual({
      cause: { environment: "sandbox", transport: "timeout" },
      sent: false,
    });
  })
);
