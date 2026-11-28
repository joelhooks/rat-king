import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { socketCodes } from "../src/socket.ts";
import { trafficSockets } from "../src/traffic-socket.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 700, minimum: 1 }));

const unsupported = (): never => {
  throw new Error("unexpected platform call");
};

const Attachment = Schema.Struct({
  deadline: Schema.Int,
  expiresAt: Schema.Int,
  state: Schema.Literals([
    "awaitingAuth",
    "authenticating",
    "authenticated",
    "closed",
  ]),
});

const socket = (initial: typeof Attachment.Type) => {
  let attached = initial;
  const notices: string[] = [];
  const closes: number[] = [];

  const port: WebSocket = {
    accept: unsupported,
    addEventListener: unsupported,
    binaryType: "arraybuffer",
    close: (code) => {
      if (code !== undefined) {
        closes.push(code);
      }
    },
    deserializeAttachment: () => attached,
    dispatchEvent: unsupported,
    extensions: null,
    protocol: null,
    readyState: 1,
    removeEventListener: unsupported,
    send: (value) => {
      notices.push(Schema.decodeUnknownSync(Schema.String)(value));
    },
    serializeAttachment: (value: typeof Attachment.Type) => {
      attached = Schema.decodeUnknownSync(Attachment)(value);
    },
    url: null,
  };

  return { attachment: () => attached, closes, notices, port };
};

const fixture = (ports: WebSocket[], seq: number) => {
  const ctx: DurableObjectState = {
    abort: unsupported,
    acceptWebSocket: unsupported,
    blockConcurrencyWhile: unsupported,
    get exports() {
      return unsupported();
    },
    get facets() {
      return unsupported();
    },
    getHibernatableWebSocketEventTimeout: unsupported,
    getTags: unsupported,
    getWebSocketAutoResponse: unsupported,
    getWebSocketAutoResponseTimestamp: unsupported,
    getWebSockets: () => ports,
    get id() {
      return unsupported();
    },
    props: undefined,
    setHibernatableWebSocketEventTimeout: unsupported,
    setWebSocketAutoResponse: unsupported,
    get storage() {
      return unsupported();
    },
    waitUntil: unsupported,
  };

  return trafficSockets(
    ctx,
    () => Effect.die("unexpected authentication"),
    () => seq
  );
};

const wait = {
  deadline: Number.MAX_SAFE_INTEGER,
  expiresAt: Number.MAX_SAFE_INTEGER,
  state: "awaitingAuth" as const,
};

it.effect.prop(
  "a traffic upgrade with query parameters is rejected before opening a socket",
  [n],
  ([i]) =>
    Effect.gen(function* queryRefused() {
      const request = new Request(`https://api.example.invalid/?fixture=${i}`, {
        headers: { upgrade: "websocket" },
      });

      const api = fixture([], i);
      const response = yield* Effect.promise(api.fetch.bind(api, request));

      expect(response.status).toBe(400);
    })
);

it.effect.prop(
  "ordinary or wrong-verb requests cannot enter the traffic upgrade path",
  [n, Schema.Boolean],
  ([i, wrongVerb]) =>
    Effect.gen(function* upgradeRequired() {
      const request = new Request(
        "https://api.example.invalid/",
        wrongVerb
          ? { headers: { upgrade: "websocket" }, method: "POST" }
          : { headers: { upgrade: "not-websocket" } }
      );

      const api = fixture([], i);
      const response = yield* Effect.promise(api.fetch.bind(api, request));

      expect(response.status).toBe(400);
    })
);

it.effect.prop(
  "the thirty-second live subscription reaches the connection cap before a socket is allocated",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 32 }))],
  ([size]) =>
    Effect.gen(function* cap() {
      const ports = Array.from({ length: size }, () => socket(wait).port);

      const request = new Request("https://api.example.invalid/", {
        headers: { upgrade: "WebSocket" },
      });

      const api = fixture(ports, size);
      const response = yield* Effect.promise(api.fetch.bind(api, request));

      expect(response.status).toBe(503);
    })
);

it.prop(
  "broadcast expires authenticated readers before publishing a watermark but leaves awaiting readers alone",
  [n],
  ([seq]) => {
    const expired = socket({ ...wait, expiresAt: 0, state: "authenticated" });
    const waiting = socket(wait);
    const alive = socket({ ...wait, state: "authenticated" });
    fixture([expired.port, waiting.port, alive.port], seq).broadcast();
    expect(expired.closes).toEqual([socketCodes.timeout]);
    expect(expired.notices).toEqual([]);
    expect(waiting.attachment()).toEqual(wait);
    expect(waiting.notices).toEqual([]);
    expect(alive.notices).toEqual([
      JSON.stringify({
        $type: "sh.mschf.ratking.mailbox.subscribeTraffic#notice",
        seq,
      }),
    ]);
  }
);

it.effect.prop(
  "alarm expires awaiting connections by auth deadline and authenticated connections by lease deadline",
  [n],
  ([seq]) =>
    Effect.gen(function* expiration() {
      const awaiting = socket({ ...wait, deadline: 0 });

      const authenticated = socket({
        ...wait,
        expiresAt: 0,
        state: "authenticated",
      });

      const closed = socket({ ...wait, state: "closed" });

      const api = fixture(
        [awaiting.port, authenticated.port, closed.port],
        seq
      );

      yield* Effect.promise(api.alarm.bind(api));
      expect(awaiting.closes).toEqual([socketCodes.timeout]);
      expect(authenticated.closes).toEqual([socketCodes.timeout]);
      expect(closed.closes).toEqual([]);
    })
);
