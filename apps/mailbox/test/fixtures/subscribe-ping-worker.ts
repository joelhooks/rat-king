/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Subscribe from "@rat-king/lexicon/mailbox.subscribe";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { DateTime, Effect, Equal, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { flow } from "effect/Function";
import { HttpClient } from "effect/http";
import * as fc from "fast-check";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import {
  PING_INTERVAL_MS,
  pingFrame,
  sendIfOpen,
  socketCodes,
} from "../../src/socket.ts";
import worker, { Mailbox as ProductionMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

const LEASE_MS = 300_000;

const settled = "settled";

const clock = { at: 1_800_000_000_000 };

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

interface FixtureBindings extends Omit<Bindings, "MAILBOX"> {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

type TestIdentity = Effect.Success<ReturnType<typeof identity>>;

interface Line {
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

interface Real {
  readonly acquire: Effect.Effect<Lease.MainValue>;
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

interface Model {
  answeredAt: number;
  endsAt: number;
  lease: Lease.MainValue | undefined;
  line: Line | undefined;
  replaced: boolean;
}

const held = (model: Readonly<Model>) =>
  model.lease !== undefined && !model.replaced && model.endsAt > clock.at;

const expected = (type: "notice" | "pong", seq: number) => ({
  $type: `sh.mschf.ratking.mailbox.subscribe#${type}`,
  seq,
});

const command = (
  name: string,
  able: (model: Readonly<Model>) => boolean,
  act: (model: Model, real: Real) => Effect.Effect<void, TestFailure>
): fc.AsyncCommand<Model, Real> => ({
  check: able,
  run: (model, real) => Effect.runPromise(act(model, real)),
  toString: () => name,
});

const always = () => true;

const online = (model: Readonly<Model>) => model.line !== undefined;

const closes = Effect.fn("Test.closes")(function* closes(
  model: Model,
  line: Line,
  frames: readonly unknown[],
  code: number,
  what: string
) {
  yield* assert(
    frames.length === 0 && line.closed() === code,
    `${what}: expected a silent close with ${code}, got ${line.closed()} after ${JSON.stringify(frames)}`
  );
  model.line = undefined;
});

const leased = Effect.fn("Test.leased")(function* leased(
  model: Model,
  real: Real
) {
  if (model.lease !== undefined && held(model)) {
    return model.lease;
  }

  const { line } = model;
  const acquire = yield* Effect.cached(real.acquire);

  clock.at = Math.max(clock.at, model.endsAt);

  if (line !== undefined) {
    const frames = yield* line.heard(acquire.pipe(Effect.andThen(real.settle)));

    yield* closes(model, line, frames, socketCodes.stale, "A newer lease");
  }

  const lease = yield* acquire;

  model.lease = lease;
  model.endsAt = clock.at + LEASE_MS;
  model.replaced = false;

  return lease;
});

const signIn = command(
  "signIn",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const line = yield* real.open(yield* leased(model, real));
    const frames = yield* line.say(yield* real.signIn);

    yield* assert(
      Equal.equals(frames, [
        { ...expected("notice", yield* real.newest), answersPing: true },
      ]),
      `The first notice must say that a ping is answered: ${JSON.stringify(frames)}, closed ${line.closed()}`
    );
    model.line = line;
    model.answeredAt = 0;
  })
);

const pingFirst = command(
  "pingFirst",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const line = yield* real.open(yield* leased(model, real));

    yield* closes(
      { ...model },
      line,
      yield* line.say(pingFrame),
      socketCodes.auth,
      "Ping before signing in"
    );
  })
);

const moments = {
  "just before the lease ends": ({ endsAt }: Readonly<Model>) => endsAt - 1,
  "just before the next answer": ({ answeredAt }: Readonly<Model>) =>
    answeredAt + PING_INTERVAL_MS - 1,
  now: () => clock.at,
  "when the lease ends": ({ endsAt }: Readonly<Model>) => endsAt,
  "when the next answer is due": ({ answeredAt }: Readonly<Model>) =>
    answeredAt + PING_INTERVAL_MS,
};

const ping = (when: keyof typeof moments) =>
  command(
    `ping ${when}`,
    online,
    Effect.fnUntraced(function* act(model, real) {
      const { line } = model;

      if (line === undefined) {
        return;
      }

      clock.at = Math.max(clock.at, moments[when](model));

      const before = yield* real.contents;
      const frames = yield* line.say(pingFrame);

      const after = yield* real.contents;

      yield* assert(
        Equal.equals(after, before),
        `A ping changed the mailbox: ${before.filter((row) => !after.includes(row)).join(" ")} became ${after.filter((row) => !before.includes(row)).join(" ")}`
      );

      if (!held(model)) {
        yield* closes(model, line, frames, socketCodes.stale, "Lost lease");

        return;
      }

      const due = clock.at >= model.answeredAt + PING_INTERVAL_MS;

      yield* assert(
        line.closed() === undefined &&
          Equal.equals(
            frames,
            due ? [expected("pong", yield* real.newest)] : []
          ),
        `A ping ${due ? "" : "too soon "}heard ${JSON.stringify(frames)}, closed ${line.closed()}`
      );

      if (due) {
        model.answeredAt = clock.at;
      }
    })
  );

const letter = command(
  "letter",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const { line } = model;
    const send = real.letter.pipe(Effect.andThen(real.settle));

    if (line === undefined) {
      yield* send;

      return;
    }

    const frames = yield* line.heard(send);

    if (held(model)) {
      yield* assert(
        Equal.equals(frames, [expected("notice", yield* real.newest)]),
        `A letter was announced as ${JSON.stringify(frames)}`
      );

      return;
    }

    yield* closes(
      model,
      line,
      frames,
      socketCodes.stale,
      "Letter after a lost lease"
    );
  })
);

const renew = command(
  "renew",
  held,
  Effect.fnUntraced(function* act(model, real) {
    if (model.lease !== undefined) {
      yield* real.renew(model.lease);
      model.endsAt = clock.at + LEASE_MS;
    }
  })
);

const replace = command(
  "replaceUnannounced",
  held,
  Effect.fnUntraced(function* act(model, real) {
    yield* real.replaceUnannounced;
    model.replaced = true;
  })
);

const wait = (ms: number) =>
  command(`wait(${ms})`, always, () =>
    Effect.sync(() => {
      clock.at += ms;
    })
  );

const other = (frame: string) =>
  command(
    `other(${JSON.stringify(frame)})`,
    online,
    Effect.fnUntraced(function* act(model) {
      if (model.line !== undefined) {
        yield* closes(
          model,
          model.line,
          yield* model.line.say(frame),
          socketCodes.auth,
          "A frame that is not the ping"
        );
      }
    })
  );

const commands = fc.commands(
  [
    fc.constant(signIn),
    fc.constant(signIn),
    fc.constant(ping("now")),
    fc.constant(ping("now")),
    fc.constant(ping("just before the next answer")),
    fc.constant(ping("when the next answer is due")),
    fc.constant(ping("just before the lease ends")),
    fc.constant(ping("when the lease ends")),
    fc.constant(pingFirst),
    fc.constant(letter),
    fc.constant(renew),
    fc.constant(replace),
    fc.constant(replace),
    fc.integer({ max: LEASE_MS, min: 1 }).map(wait),
    fc
      .oneof(
        fc.constantFrom(
          ` ${pingFrame}`,
          pingFrame.replace("}", ',"seq":1}'),
          pingFrame.replace("#ping", "#auth")
        ),
        fc.string().filter((text) => text !== pingFrame)
      )
      .map(other),
  ],
  { maxCommands: 30 }
);

const ends = () => DateTime.formatIso(DateTime.makeUnsafe(clock.at + LEASE_MS));

const realFor = Effect.fn("Test.realMailbox")(function* realFor(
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

const holds = (real: Real) =>
  fc.assert(
    fc.asyncProperty(commands, (steps) =>
      Effect.runPromise(
        Effect.promise(() =>
          fc.asyncModelRun(() => {
            clock.at += LEASE_MS;

            return {
              model: {
                answeredAt: 0,
                endsAt: 0,
                lease: undefined,
                line: undefined,
                replaced: false,
              },
              real,
            };
          }, steps)
        ).pipe(Effect.andThen(real.hangUp))
      )
    ),
    { includeErrorInReport: true, numRuns: 200 }
  );

export default {
  test: flow(
    Effect.fn("Test.subscribePing")(function* subscribePing(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      Date.now = () => clock.at;

      const real = yield* realFor(
        bindings,
        yield* identity("did:web:recipient.example.invalid"),
        yield* identity("did:web:sender.example.invalid")
      );

      yield* Effect.promise(() => holds(real));
    }),
    Effect.scoped,
    Effect.runPromise
  ),
};
