/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Subscribe from "@rat-king/lexicon/mailbox.subscribe";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { DateTime, Effect, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { HttpClient } from "effect/http";
import type { Socket } from "effect/socket";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import { WebSocketPort } from "../../../../packages/mailbox-client/src/watch.ts";
import { document } from "../../../../packages/mailbox-client/test/identity.ts";
import type { identity } from "../../../../packages/mailbox-client/test/identity.ts";
import { serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import { sendIfOpen } from "../../src/socket.ts";
import worker, { Mailbox as ProductionMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export const LEASE_MS = 300_000;

export const settled = "settled";

export const clock = { at: 1_800_000_000_000 };

export class Mailbox extends ProductionMailbox {
  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    return super.webSocketMessage(socket, message).then(() => {
      sendIfOpen(socket, settled);
    });
  }

  know(documents: string) {
    this.env = { ...this.env, DID_DOCUMENTS: documents };
  }

  markSettled() {
    for (const socket of this.ctx.getWebSockets()) {
      sendIfOpen(socket, settled);
    }
  }

  newest() {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT COALESCE(MAX(seq),0) AS seq FROM events"
    );

    return Schema.decodeUnknownSync(Schema.Int)(row?.seq);
  }

  wakeNow() {
    return this.alarm();
  }

  replaceLeaseUnannounced() {
    this.ctx.storage.sql.exec(
      "UPDATE lease SET value=json_set(value,'$.generation',json_extract(value,'$.generation')+1)"
    );
  }

  contentsWithoutBackgroundQueues() {
    const { sql } = this.ctx.storage;

    const tables = [
      ...sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT IN ('name_outbox','traffic_outbox') ORDER BY name"
      ),
    ].map(({ name }) => Schema.decodeUnknownSync(Schema.String)(name));

    return tables.flatMap((name) =>
      [...sql.exec(`SELECT * FROM "${name}"`)].map(
        (row) => `${name} ${JSON.stringify(row)}`
      )
    );
  }
}

export interface FixtureBindings extends Omit<Bindings, "MAILBOX"> {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

export const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

export type TestIdentity = Effect.Success<ReturnType<typeof identity>>;

export interface Line {
  readonly closed: () => number | undefined;
  readonly hangUp: Effect.Effect<void>;
  readonly say: (
    text: string
  ) => Effect.Effect<readonly Subscribe.MessageValue[]>;
  readonly heard: (
    trigger: Effect.Effect<unknown>
  ) => Effect.Effect<readonly Subscribe.MessageValue[]>;
}

const lineOver = (socket: WebSocket): Line => {
  const frames: string[] = [];
  let code: number | undefined;
  let wake: (() => void) | undefined;

  socket.addEventListener("message", ({ data }) => {
    frames.push(Schema.decodeUnknownSync(Schema.String)(data));
    wake?.();
  });
  socket.addEventListener("close", (event) => {
    ({ code } = event);
    socket.close();
    wake?.();
  });
  socket.accept();

  const quiet = Effect.callback<boolean>((resume) => {
    const check = () => {
      if (code !== undefined || frames.includes(settled)) {
        wake = undefined;
        resume(Effect.succeed(true));
      }
    };

    wake = check;
    check();
  });

  const heard = (trigger: Effect.Effect<unknown>) =>
    trigger.pipe(
      Effect.andThen(quiet),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () =>
          Effect.die(`No answer and no close after ${JSON.stringify(frames)}`),
      }),
      Effect.map(() =>
        frames
          .splice(0)
          .filter((frame) => frame !== settled)
          .map((frame) =>
            Schema.decodeUnknownSync(Schema.fromJsonString(Subscribe.Message))(
              frame
            )
          )
      )
    );

  return {
    closed: () => code,
    hangUp: Effect.sync(() => {
      if (code === undefined) {
        socket.close(1000, "The run is over");
      }
    }),
    heard,
    say: (text) =>
      heard(
        Effect.sync(() => {
          socket.send(text);
        })
      ),
  };
};

export interface Real {
  readonly acquire: Effect.Effect<Lease.MainValue>;
  readonly alarm: Effect.Effect<unknown>;
  readonly contents: Effect.Effect<readonly string[]>;
  readonly hangUp: Effect.Effect<void>;
  readonly letter: Effect.Effect<unknown>;
  readonly newest: Effect.Effect<number>;
  readonly open: (lease: Lease.MainValue) => Effect.Effect<Line>;
  readonly renew: (lease: Lease.MainValue) => Effect.Effect<unknown>;
  readonly replaceUnannounced: Effect.Effect<unknown>;
  readonly settle: Effect.Effect<unknown>;
  readonly signIn: Effect.Effect<string>;
}

const decodeFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(Subscribe.Message)
);

export const lineTo = (
  env: FixtureBindings,
  passes: (frame: Subscribe.MessageValue) => boolean = () => true
) =>
  WebSocketPort.of({
    connect: (href): Socket.WebSocketLike => {
      const target = new EventTarget();
      const url = new URL(href);
      let socket: WebSocket | undefined;

      url.protocol = "https:";

      Effect.runFork(
        Effect.gen(function* dial() {
          const { webSocket } = yield* Effect.promise(() =>
            worker.fetch(
              new Request(url, { headers: { upgrade: "websocket" } }),
              env
            )
          );

          socket = webSocket ?? undefined;
          socket?.addEventListener("message", (event) => {
            const data = Schema.decodeUnknownSync(Schema.String)(event.data);

            if (data !== settled && passes(decodeFrame(data))) {
              target.dispatchEvent(new MessageEvent("message", { data }));
            }
          });
          socket?.addEventListener("close", ({ code }) => {
            socket?.close();
            target.dispatchEvent(new CloseEvent("close", { code }));
          });
          socket?.accept();
          target.dispatchEvent(new Event("open"));
        })
      );

      return {
        addEventListener: target.addEventListener.bind(target),
        close: (code) => socket?.close(code),
        get readyState() {
          return socket === undefined ? 0 : 1;
        },
        removeEventListener: target.removeEventListener.bind(target),
        send: (data) => socket?.send(data),
      };
    },
  });

const ends = () => DateTime.formatIso(DateTime.makeUnsafe(clock.at + LEASE_MS));

export const realFor = Effect.fn("Test.realMailbox")(function* realFor(
  bindings: FixtureBindings,
  recipient: TestIdentity,
  sender: TestIdentity
) {
  const recipientDoc = yield* document(recipient);

  const env = {
    ...bindings,
    DID_DOCUMENTS: JSON.stringify([yield* document(sender), recipientDoc]),
  };

  const box = bindings.MAILBOX.getByName(recipient.did);
  yield* Effect.promise(() => box.know(env.DID_DOCUMENTS));

  const mail = yield* prepare({
    endpoint: "https://mail.example.invalid",
    own: yield* ownIdentity(sender),
    peers: [recipientDoc],
    serviceDid: env.SERVICE_DID,
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("fixture must never dial HTTP"))
    )
  );

  const tokenFor = Effect.fnUntraced(function* tokenFor(
    caller: TestIdentity,
    lxm: string
  ) {
    const now = Math.floor(clock.at / 1000);

    return yield* serviceToken(
      {
        aud: `${env.SERVICE_DID}#mailbox`,
        exp: now + 60,
        iat: now,
        iss: caller.did,
        jti: uuidV4Unsafe(),
        lxm,
      },
      yield* importSigning(caller),
      `${caller.did}#atproto`
    );
  });

  const lines = new Set<Line>();

  const real: Real = {
    acquire: Effect.promise(() =>
      box.acquireLease(
        JSON.stringify({
          did: recipient.did,
          expiresAt: ends(),
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#pi",
            sessionId: "subscribe-ping-fixture",
          },
        })
      )
    ).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Lease.Main))),
      Effect.orDie
    ),
    alarm: Effect.promise(() => box.wakeNow()),
    contents: Effect.promise(() => box.contentsWithoutBackgroundQueues()),
    hangUp: Effect.suspend(() =>
      Effect.forEach(
        lines,
        (line) =>
          line.hangUp.pipe(
            Effect.andThen(Effect.sync(() => lines.delete(line)))
          ),
        { discard: true }
      )
    ),
    letter: Effect.gen(function* post() {
      const token = yield* tokenFor(sender, Send.Method.nsid);

      const body = yield* Schema.encodeUnknownEffect(Send.Input)({
        envelope: yield* mail.seal(recipient.did, "a letter", {
          encrypt: true,
        }),
      });

      const response = yield* Effect.promise(() =>
        worker.fetch(
          new Request(`https://mail.example.invalid/xrpc/${Send.Method.nsid}`, {
            body: JSON.stringify(body),
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            method: "POST",
          }),
          env
        )
      );

      yield* assert(response.status === 200, `Send: ${response.status}`);
    }).pipe(Effect.orDie),
    newest: Effect.promise(() => box.newest()),
    open: Effect.fnUntraced(function* open({ generation, leaseId }) {
      const url = new URL(
        Subscribe.Method.path,
        "https://mail.example.invalid"
      );

      url.search = new URLSearchParams({
        generation: String(generation),
        leaseId,
        recipientDid: recipient.did,
      }).toString();

      const { status, webSocket } = yield* Effect.promise(() =>
        worker.fetch(
          new Request(url, { headers: { upgrade: "websocket" } }),
          env
        )
      );

      if (!webSocket) {
        return yield* Effect.die(`Upgrade: ${status}`);
      }

      const line = lineOver(webSocket);
      lines.add(line);

      return line;
    }),
    renew: ({ did, generation, leaseId }) =>
      Effect.promise(() =>
        box.renewLease(
          JSON.stringify({ did, expiresAt: ends(), generation, leaseId })
        )
      ),
    replaceUnannounced: Effect.promise(() => box.replaceLeaseUnannounced()),
    settle: Effect.promise(() => box.markSettled()),
    signIn: tokenFor(recipient, Subscribe.Method.nsid).pipe(
      Effect.map((token) =>
        JSON.stringify({
          $type: "sh.mschf.ratking.mailbox.subscribe#auth",
          token,
        })
      ),
      Effect.orDie
    ),
  };

  return real;
});
