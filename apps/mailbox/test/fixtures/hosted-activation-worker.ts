import { makeHostedAgent } from "@rat-king/agent-runtime/hosted";
import type { HostedBindings } from "@rat-king/agent-runtime/hosted";
import { Journal } from "@rat-king/agent-runtime/mailbox-loop";
/* oxlint-disable typescript/promise-function-async -- Direct workerd RPC returns a Promise. */
import * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { Clock, DateTime, Effect, Schema } from "effect";
import { flow } from "effect/Function";
import { HttpClient } from "effect/http";

import {
  Identity,
  importSigning,
} from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import { document } from "../../../../packages/mailbox-client/test/identity.ts";
import { agentMailbox, hostedAdapter } from "../../src/agent-mailbox.ts";
import { base64url, serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import hosted from "../../src/hosted-worker.ts";
import type { HostedMailboxBindings } from "../../src/hosted-worker.ts";
import { pingFrame, socketCodes } from "../../src/socket.ts";
import ordinary from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";
import type { Mailbox } from "./hosted-activation-mailbox.ts";

export { AuthTokens, Issuer } from "../../src/hosted-worker.ts";

const first = "did:web:one.example.invalid";

const second = "did:web:two.example.invalid";

export { Mailbox } from "./hosted-activation-mailbox.ts";

let calls = 0;

const transient = [
  "retired",
  "retiredFrame",
  404,
  "retired",
  "retiredFrame",
  404,
  "refused",
  429,
  500,
  502,
  503,
  504,
  "hang",
  "cut",
  "truncated",
  401,
  403,
  408,
  520,
  522,
  529,
  599,
  "html",
  "overload",
  "proxy",
  "credential",
  "oversize",
  "silence",
  "endless",
] as const;

const finalErrors = [400, "filter", "invalid", "context"] as const;

const responses = [
  ...transient,
  "steady",
  ...finalErrors,
  401,
  401,
  401,
  401,
  401,
  401,
] as const;

const headersSse = { "content-type": "text/event-stream" };

const partial =
  'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"answer"},"finish_reason":null}]}\n\n';

const end = (finish: string) =>
  `data: {"choices":[{"index":0,"delta":{},"finish_reason":"${finish}"}]}\n\ndata: [DONE]\n\n`;

const success = end("stop");

const delayed = (mode: "steady" | "silence" | "endless") => {
  let count = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      return Effect.runPromise(
        Effect.gen(function* produce() {
          yield* Effect.sleep(mode === "silence" ? 350 : 65);
          count += 1;

          if (count === (mode === "endless" ? 18 : 6)) {
            controller.enqueue(new TextEncoder().encode(success));
            controller.close();

            return;
          }

          controller.enqueue(new TextEncoder().encode(partial));
        })
      );
    },
  });

  return new Response(stream, { headers: headersSse });
};

const retired = {
  error: {
    code: "model_not_found",
    message: "Unknown model",
    type: "invalid_request_error",
  },
};

const frames = {
  context:
    'data: {"error":{"code":"context_length_exceeded","message":"too long"}}\n\n',
  credential:
    'data: {"error":{"type":"invalid_request_error","code":"invalid_credentials"}}\n\n',
  filter: partial + end("content_filter"),
  invalid:
    'data: {"error":{"type":"invalid_request_error","message":"bad input"}}\n\n',
  overload: `${partial}data: {"error":{"message":"Overloaded","type":"overloaded_error","code":529}}\n\n`,
  proxy: `${partial}data: {"error":{"message":"upstream connect error","type":"server_error","code":502}}\n\ndata: [DONE]\n\n`,
  retiredFrame: `${partial}data: ${JSON.stringify(retired)}\n\ndata: [DONE]\n\n`,
  truncated: partial,
};

const isFrame = (mode: string | undefined): mode is keyof typeof frames =>
  mode !== undefined && Object.hasOwn(frames, mode);

const gatewayResponse = (
  call: number,
  signal: AbortSignal | null | undefined
) => {
  const mode = responses[call - 1];

  if (Schema.is(Schema.Number)(mode)) {
    return Promise.resolve(
      Response.json(
        { error: { message: "rejected", type: "request_error" } },
        { status: mode }
      )
    );
  }

  if (isFrame(mode)) {
    return Promise.resolve(new Response(frames[mode], { headers: headersSse }));
  }

  switch (mode) {
    case "retired": {
      return Promise.resolve(Response.json(retired, { status: 400 }));
    }

    case "refused": {
      return Promise.reject(new TypeError("connection refused"));
    }

    case "hang": {
      return Effect.runPromise(Effect.never, signal ? { signal } : {});
    }

    case "html": {
      return Promise.resolve(
        new Response("<html>offline</html>", {
          headers: { "content-type": "text/html" },
        })
      );
    }

    case "cut": {
      return Promise.resolve(
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new TypeError("stream dropped"));
            },
            start(controller) {
              controller.enqueue(new TextEncoder().encode(partial));
            },
          }),
          { headers: headersSse }
        )
      );
    }

    case "steady":
    case "silence":
    case "endless": {
      return Promise.resolve(delayed(mode));
    }

    case "oversize": {
      return Promise.resolve(
        new Response(
          `:${"x".repeat(4 * 1024 * 1024)}\n\n${partial}${success}`,
          { headers: headersSse }
        )
      );
    }

    case undefined: {
      return Promise.resolve(
        new Response(partial + success, { headers: headersSse })
      );
    }

    default: {
      return Promise.reject(new Error("Unexpected fixture response"));
    }
  }
};

const ProductionAgent = makeHostedAgent<HostedMailboxBindings & HostedBindings>(
  {
    ...hostedAdapter,
    gatewaySilenceMs: 200,
    gatewayTimeoutMs: 750,
    outbound: (_input, init) => {
      calls += 1;

      return gatewayResponse(calls, init?.signal);
    },
  }
);

export class Agent extends ProductionAgent {
  constructor(
    ctx: DurableObjectState,
    env: HostedMailboxBindings & HostedBindings
  ) {
    const { AGENT_WAKE_SINCE: cutoff, ...rest } = env;

    if (ctx.id.name === "unset") {
      delete rest.AGENT_DAILY_REQUESTS;
    }

    if (ctx.id.name === "zero") {
      rest.AGENT_DAILY_REQUESTS = "0";
    }

    if (ctx.id.name === second) {
      Object.assign(rest, {
        AGENT_DAILY_REQUESTS: "60",
        AGENT_MODEL: "gateway",
        MODEL_GATEWAY_BASE_URL: "https://gateway.example.invalid/v1",
        MODEL_GATEWAY_CREDENTIAL: "fixture",
      });
    }

    super(
      ctx,
      ctx.id.name === "missing" || cutoff === undefined
        ? rest
        : {
            ...rest,
            AGENT_WAKE_SINCE:
              ctx.id.name === "invalid" ? "2020-02-31T00:00:00Z" : cutoff,
          }
    );
  }

  override alarm() {
    return this.ctx.storage.sync();
  }

  tick() {
    return super.alarm();
  }

  makeDue() {
    this.ctx.storage.sql.exec(
      "UPDATE agent_loop_meta SET value='0' WHERE key='next_drain_at'"
    );
  }

  private lookupFault: "fail" | "busy" | undefined;

  nextLookup(fault: "fail" | "busy") {
    this.lookupFault = fault;
  }

  override dropTarget() {
    const fault = this.lookupFault;
    this.lookupFault = undefined;

    if (fault === "fail") {
      throw new TestFailure({ message: "Fixture agent unavailable" });
    }

    if (fault === "busy") {
      this.ctx.waitUntil(super.alarm());
    }

    return super.dropTarget();
  }

  hideJournal(hidden: boolean) {
    this.ctx.storage.sql.exec(
      hidden
        ? "ALTER TABLE agent_loop RENAME TO hidden_loop"
        : "ALTER TABLE hidden_loop RENAME TO agent_loop"
    );
  }

  submission(
    from: string,
    to: string,
    op: "move" | "copy" | "remove" | "bad" | "invalid"
  ) {
    const { sql } = this.ctx.storage;

    if (op === "move") {
      sql.exec(
        "UPDATE agent_loop SET request_id=? WHERE request_id=?",
        to,
        from
      );
    } else if (op === "remove") {
      sql.exec("DELETE FROM agent_loop WHERE request_id=?", to);
    } else if (op === "copy") {
      sql.exec(
        "INSERT INTO agent_loop SELECT ?,value FROM agent_loop WHERE request_id=?",
        to,
        from
      );
    } else {
      sql.exec(
        "INSERT INTO agent_loop VALUES (?,?)",
        to,
        op === "bad" ? '{"_tag":"submitted"}' : "{"
      );
    }

    return [
      ...sql.exec(
        "SELECT request_id FROM agent_loop WHERE CASE WHEN json_valid(value) THEN json_extract(value,'$._tag')='submitted' ELSE 0 END"
      ),
    ].length;
  }

  crashAtPause() {
    this.ctx.storage.sql.exec(
      "UPDATE agent_loop_meta SET value='6' WHERE key='failures'"
    );
  }

  exhaustOnSubmission() {
    this.ctx.storage.sql.exec(
      "CREATE TRIGGER drain_cap AFTER INSERT ON agent_threads WHEN (SELECT value FROM agent_loop_meta WHERE key='failures')='1' BEGIN INSERT OR REPLACE INTO agent_usage VALUES (CAST(unixepoch()/86400 AS INTEGER),60); END"
    );
  }
  restoreCap() {
    this.ctx.storage.sql.exec("DROP TRIGGER drain_cap");
    this.ctx.storage.sql.exec("UPDATE agent_usage SET day=day-1");
  }

  nextWindow() {
    this.ctx.storage.sql.exec("UPDATE agent_usage SET day=day-1");
    this.ctx.storage.sql.exec(
      "UPDATE agent_threads SET started=started-600001"
    );
  }

  counters() {
    const read = (query: string) =>
      Number([...this.ctx.storage.sql.exec(query)][0]?.value ?? 0);

    return {
      calls,
      failures: read("SELECT value FROM agent_loop_meta WHERE key='failures'"),
      pausedSince: read(
        "SELECT value FROM agent_loop_meta WHERE key='paused_since'"
      ),
      queued: read(
        "SELECT COUNT(*) AS value FROM agent_notices WHERE envelope IS NULL OR envelope<>''"
      ),
      requests: read("SELECT SUM(requests) AS value FROM agent_usage"),
      sent: read(
        "SELECT COUNT(*) AS value FROM agent_notices WHERE envelope=''"
      ),
    };
  }

  due() {
    return this.ctx.storage.getAlarm();
  }

  deadline() {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT value FROM agent_loop_meta WHERE key='next_drain_at'"
    );

    return Number(row?.value);
  }
}

interface Fixture extends Bindings {
  readonly DESK_FIXTURE: string;
  readonly OPERATOR_FIXTURE: string;
  readonly READER_FIXTURE: string;
  readonly PHASE: string;
  readonly AGENT_IDENTITIES_CREDENTIAL: string;
  readonly AGENT: DurableObjectNamespace<Agent>;
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

const signedToken = Effect.fn("Test.signedToken")(function* signedToken(
  env: Fixture,
  caller: typeof Identity.Type,
  nsid: string
) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

  return yield* serviceToken(
    {
      aud: `${env.SERVICE_DID}#mailbox`,
      exp: now + 60,
      iat: now,
      iss: caller.did,
      jti: base64url(crypto.getRandomValues(new Uint8Array(16))),
      lxm: nsid,
    },
    yield* importSigning(caller)
  );
});

const read = Effect.fn("Test.hostedRead")(function* read(
  env: Fixture,
  method:
    | "status"
    | "checkActivation"
    | "drop"
    | "dropTarget"
    | "runtime.acquireLease"
    | "mailbox.listTraffic"
    | "mailbox.send",
  caller?: typeof Identity.Type,
  options: {
    readonly did?: string | null;
    readonly duplicate?: boolean;
    readonly wrongMethod?: boolean;
    readonly ordinary?: boolean;
    readonly body?: string;
    readonly verb?: string;
  } = {}
) {
  const nsid = method.includes(".")
    ? `sh.mschf.ratking.${method}`
    : `sh.mschf.ratking.agent.${method}`;

  const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");

  if (options.did !== null) {
    url.searchParams.set("did", options.did ?? first);
  }

  if (options.duplicate === true) {
    url.searchParams.append("did", first);
  }

  const headers = new Headers();

  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }

  if (caller) {
    const token = yield* signedToken(
      env,
      caller,
      options.wrongMethod === true ? "sh.mschf.ratking.agent.drop" : nsid
    );

    headers.set("authorization", `Bearer ${token}`);
  }

  return yield* Effect.promise(() =>
    (options.ordinary === true ? ordinary : hosted).fetch(
      new Request(url, {
        body: options.body ?? null,
        headers,
        method: options.verb ?? "GET",
      }),
      env
    )
  );
});

const deskIdentity = (env: Fixture) =>
  Schema.decodeEffect(Schema.fromJsonString(Identity))(env.DESK_FIXTURE);

const operatorIdentity = (env: Fixture) =>
  Schema.decodeEffect(Schema.fromJsonString(Identity))(env.OPERATOR_FIXTURE);

const stamp = (now: number) => DateTime.formatIso(DateTime.makeUnsafe(now));

const ordinaryReaderDenied = Effect.fn("Test.ordinaryReaderDenied")(
  function* ordinaryReaderDenied(env: Fixture, reader: typeof Identity.Type) {
    const [recipient] = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Tuple([Identity, Identity]))
    )(env.AGENT_IDENTITIES_CREDENTIAL);

    const mail = yield* prepare({
      endpoint: "https://mail.example.invalid",
      own: yield* ownIdentity(reader),
      peers: [yield* document(recipient)],
      serviceDid: env.SERVICE_DID,
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("No outbound HTTP"))
      )
    );

    const envelope = yield* mail.seal(first, "reader must not wake agent", {
      encrypt: true,
    });

    const send = yield* read(env, "mailbox.send", reader, {
      body: yield* Schema.encodeEffect(Schema.fromJsonString(Send.Input))(
        Send.Input.make({ envelope })
      ),
      did: null,
      verb: "POST",
    });

    const lease = yield* read(env, "runtime.acquireLease", reader, {
      body: JSON.stringify({
        did: reader.did,
        expiresAt: stamp((yield* Clock.currentTimeMillis) + 60_000),
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#other",
          kind: "monitor",
        },
      }),
      did: null,
      verb: "POST",
    });

    const observer = { ...env, OBSERVER_DIDS: JSON.stringify([reader.did]) };

    const traffic = yield* read(observer, "mailbox.listTraffic", reader, {
      did: null,
    });

    const status = yield* read(observer, "status", reader);

    const codes = [send, lease, traffic, status].map(
      (response) => response.status
    );

    yield* assert(
      codes.every((code) => code === 403),
      `Expected status reader 403 for send, lease, traffic and observer overlap: ${codes.join(",")}`
    );
  }
);

const socketResult = Effect.fn("Test.socketResult")(function* socketResult(
  env: Fixture,
  caller: typeof Identity.Type,
  params?: URLSearchParams
) {
  const nsid = params
    ? "sh.mschf.ratking.mailbox.subscribe"
    : "sh.mschf.ratking.mailbox.subscribeTraffic";

  const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");

  if (params) {
    url.search = params.toString();
  }

  const token = yield* signedToken(env, caller, nsid);

  const response = yield* Effect.promise(() =>
    hosted.fetch(new Request(url, { headers: { upgrade: "websocket" } }), env)
  );

  const socket = response.webSocket;

  if (response.status !== 101 || !socket) {
    return yield* new TestFailure({
      message: `${nsid} upgrade failed: ${response.status}`,
    });
  }

  return yield* Effect.callback<number>((resume) => {
    let pinged = false;

    socket.accept();
    socket.addEventListener("close", ({ code }) => {
      resume(Effect.succeed(pinged && code === socketCodes.auth ? 0 : code));
    });
    socket.addEventListener("message", ({ data }) => {
      if (params && !pinged && !String(data).includes("answersPing")) {
        pinged = true;
        socket.send(pingFrame);

        return;
      }

      socket.close(1000, "Done");
      resume(Effect.succeed(params ? 1 : 0));
    });
    socket.send(JSON.stringify({ $type: `${nsid}#auth`, token }));

    return Effect.sync(() => {
      socket.close();
    });
  }).pipe(Effect.timeout("4 seconds"));
});

const proveSocketScope = Effect.fn("Test.socketScope")(
  function* proveSocketScope(
    env: Fixture,
    caller: typeof Identity.Type,
    expected: number
  ) {
    const { did } = caller;
    const inbox = env.MAILBOX.getByName(did);
    const expiresAt = stamp((yield* Clock.currentTimeMillis) + 60_000);

    const raw = yield* Effect.promise(() =>
      inbox.acquireLease(
        JSON.stringify({
          did,
          expiresAt,
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#other",
            kind: "monitor",
          },
        })
      )
    );

    const { generation, leaseId } = yield* Schema.decodeEffect(
      Schema.fromJsonString(Lease.Main)
    )(raw);

    const params = new URLSearchParams({
      generation: String(generation),
      leaseId,
      recipientDid: did,
    });

    const own = yield* socketResult(env, caller, params);
    const traffic = yield* socketResult(env, caller);
    yield* Effect.promise(() =>
      inbox.releaseLease(JSON.stringify({ did, generation, leaseId }))
    );
    yield* assert(
      own === expected && traffic === expected,
      `Socket authorization, with pings neither offered nor answered: mailbox ${own}, traffic ${traffic}, expected ${expected}`
    );
  }
);

const proveStatusReader = Effect.fn("Test.statusReader")(
  function* proveStatusReader(env: Fixture) {
    const reader = yield* Schema.decodeEffect(Schema.fromJsonString(Identity))(
      env.READER_FIXTURE
    );

    const scoped = {
      ...env,
      AGENT_STATUS_READER_DID: reader.did,
      HOSTED_AGENTS: JSON.stringify([first]),
      OBSERVER_DIDS: "[]",
    };

    const { AGENT_STATUS_READER_DID: _grant, ...unconfigured } = env;
    yield* assert(
      (yield* read(unconfigured, "status", reader)).status === 403,
      "Unconfigured status reader admitted"
    );
    yield* ordinaryReaderDenied(scoped, reader);
    yield* proveSocketScope(env, yield* operatorIdentity(env), 0);
    yield* proveSocketScope(env, reader, 4401);
    const result = yield* read(scoped, "status", reader);
    yield* assert(
      result.status === 200 &&
        result.headers.get("cache-control") === "no-store",
      "Dedicated status reader refused"
    );
    yield* assert(
      (yield* read(scoped, "status", reader, { wrongMethod: true })).status ===
        401,
      "Reader token admitted for wrong method"
    );
    yield* assert(
      (yield* read(scoped, "status", reader, { verb: "POST" })).status === 405,
      "Status reader POST allowed"
    );
    yield* assert(
      (yield* read(scoped, "status", reader, { ordinary: true })).status ===
        404,
      "Mailbox-only reader access"
    );
    yield* assert(
      (yield* read(scoped, "status", reader, { duplicate: true })).status ===
        403,
      "Ambiguous status target allowed"
    );
    yield* assert(
      (yield* read(
        { ...env, AGENT_STATUS_READER_DID: reader.did },
        "status",
        reader
      )).status === 403,
      "Reader accepted multiple hosted DIDs"
    );

    for (const method of ["dropTarget", "checkActivation", "drop"] as const) {
      const overlap = {
        ...scoped,
        OPERATOR_DIDS: JSON.stringify([reader.did]),
      };

      yield* assert(
        (yield* read(overlap, method, reader, {
          verb: method === "drop" ? "POST" : "GET",
        })).status === 403,
        "Operator overlap broadened reader access"
      );
    }

    for (const did of [first, second, reader.did, null]) {
      if (did !== first) {
        yield* assert(
          (yield* read(scoped, "status", reader, { did })).status === 403,
          "Status reader escaped the configured DID"
        );
      }

      for (const method of ["dropTarget", "checkActivation", "drop"] as const) {
        yield* assert(
          (yield* read(scoped, method, reader, {
            did,
            verb: method === "drop" ? "POST" : "GET",
          })).status === 403,
          "Status reader gained another hosted method"
        );
      }
    }
  }
);

const checkSetup = Effect.fn("Test.setup")(function* checkSetup(env: Fixture) {
  const desk = yield* deskIdentity(env);

  const operator = yield* operatorIdentity(env);

  const [recipient] = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Tuple([Identity, Identity]))
  )(env.AGENT_IDENTITIES_CREDENTIAL);

  yield* assert(
    (yield* read(env, "status")).status === 401,
    "Anonymous agent status was not refused"
  );
  yield* assert(
    (yield* read(env, "status", recipient)).status ===
      (env.PHASE === "bad-signing" ? 401 : 403),
    "Non-operator agent status was not refused"
  );
  yield* assert(
    (yield* read(env, "status", operator, {
      did: "did:web:other.example.invalid",
    })).status === 404,
    "Non-hosted status allowed"
  );
  yield* assert(
    (yield* read(env, "status", operator, { verb: "POST" })).status === 405,
    "POST allowed for status"
  );
  yield* assert(
    (yield* read(env, "status", operator)).status === 200,
    "Operator could not read idle status"
  );
  yield* assert(
    (yield* read(env, "checkActivation", operator)).status === 503,
    "Offline notice desk cleared activation"
  );

  yield* Effect.scoped(
    Effect.gen(function* live() {
      yield* agentMailbox(env, desk.did, yield* importSigning(desk));
      const response = yield* read(env, "checkActivation", operator);
      yield* assert(
        response.status === (env.PHASE === "seed" ? 200 : 503),
        `Invalid activation result ${env.PHASE}: ${response.status}`
      );
    })
  );
  yield* assert(
    (yield* read(env, "checkActivation", operator)).status === 503,
    "Desk release did not revoke preflight"
  );
});

const aggregate = Effect.fn("Test.aggregate")(function* aggregate(
  env: Fixture,
  did: string = first
) {
  const response = yield* read(env, "status", yield* deskIdentity(env), {
    did,
  });

  yield* assert(
    response.status === 200 &&
      response.headers.get("cache-control") === "no-store",
    "Desk could not read private status"
  );

  const status = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      consecutiveFailures: Schema.Int,
      drainInProgress: Schema.Boolean,
      lastDrop: Schema.Null,
      nextDrainAt: Schema.NullOr(Schema.Number),
      oldestDeliveredAgeMs: Schema.NullOr(Schema.Number),
      paused: Schema.Boolean,
      pausedSince: Schema.NullOr(Schema.Number),
      queuedNotices: Schema.Int,
      requestsToday: Schema.Int,
      unsettled: Schema.Struct({
        ageMs: Schema.NullOr(Schema.Int),
        episodes: Schema.Int,
        kind: Schema.NullOr(Schema.Literals(["admitted", "delivered"])),
        lastFiredAt: Schema.NullOr(Schema.Int),
        overdue: Schema.Boolean,
        thresholdMs: Schema.Int,
      }),
    })
  )(yield* Effect.promise(() => response.json()), {
    onExcessProperty: "error",
  });

  return status;
});

const checkStatus = Effect.fn("Test.status")(function* checkStatus(
  env: Fixture,
  paused: boolean
) {
  const status = yield* aggregate(env);
  yield* assert(
    !status.drainInProgress &&
      status.unsettled.kind === "delivered" &&
      status.unsettled.overdue &&
      status.unsettled.episodes === 3 &&
      status.unsettled.thresholdMs === 300_000 &&
      status.unsettled.lastFiredAt !== null &&
      status.paused === paused &&
      status.consecutiveFailures === (paused ? 6 : 1) &&
      status.requestsToday === 2 &&
      status.queuedNotices === 0 &&
      status.oldestDeliveredAgeMs !== null &&
      status.oldestDeliveredAgeMs >= 350_000 &&
      status.unsettled.ageMs === status.oldestDeliveredAgeMs &&
      (status.pausedSince !== null) === paused &&
      (status.nextDrainAt === null) === paused,
    "Wrong aggregate agent status"
  );
});

const cleared = Effect.fn("Test.cleared")(function* cleared(
  env: Fixture,
  did: string,
  episodes: number
) {
  const { unsettled, drainInProgress } = yield* aggregate(env, did);

  yield* assert(
    !drainInProgress &&
      !unsettled.overdue &&
      unsettled.episodes === episodes &&
      (unsettled.lastFiredAt === null) === (episodes === 0) &&
      unsettled.ageMs === null &&
      unsettled.kind === null,
    "Settled or intentionally skipped mail stayed overdue"
  );
});

const proveAge = Effect.fn("Test.age")(function* proveAge(env: Fixture) {
  const mailbox = env.MAILBOX.getByName(first);
  const now = yield* Clock.currentTimeMillis;

  if (env.PHASE === "seed") {
    yield* Effect.promise(() => mailbox.tickMailbox());
    const armed = yield* Effect.promise(() => mailbox.ageAlarm());
    yield* assert(
      armed !== null && armed > now + 800_000 && armed <= now + 900_000,
      "Mailbox did not preserve the independent admission deadline"
    );
    yield* Effect.promise(() =>
      mailbox.backdateOutstanding(
        "accepted",
        DateTime.formatIso(DateTime.makeUnsafe(now - 1_100_000))
      )
    );
    yield* Effect.promise(() =>
      mailbox.backdateOutstanding(
        "delivered",
        DateTime.formatIso(DateTime.makeUnsafe(now - 1_000_000))
      )
    );
  } else {
    yield* Effect.promise(() =>
      mailbox.backdateOutstanding(
        "delivered",
        DateTime.formatIso(DateTime.makeUnsafe(now - 1_200_000))
      )
    );
  }

  yield* Effect.promise(() => mailbox.tickMailbox());
  yield* Effect.promise(() => mailbox.tickMailbox());

  const { unsettled, oldestDeliveredAgeMs } = yield* aggregate(env);
  const seed = env.PHASE === "seed";
  yield* assert(
    unsettled.kind === (seed ? "admitted" : "delivered") &&
      unsettled.overdue &&
      unsettled.thresholdMs === (seed ? 900_000 : 300_000) &&
      unsettled.episodes === 1 &&
      unsettled.lastFiredAt !== null &&
      (seed ? unsettled.lastFiredAt >= now : unsettled.lastFiredAt < now) &&
      unsettled.ageMs !== null &&
      unsettled.ageMs >= (seed ? 1_100_000 : 1_200_000) &&
      oldestDeliveredAgeMs !== null &&
      (!seed || oldestDeliveredAgeMs < unsettled.ageMs),
    "Wrong clock, threshold or durable overdue episode"
  );
});

const unhanded = Effect.fn("Test.unhanded")(function* unhanded(env: Fixture) {
  const mailbox = env.MAILBOX.getByName(first);

  const stalled = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 450_000)
  );

  yield* Effect.promise(() => mailbox.backdateOutstanding("accepted", stalled));
  yield* Effect.promise(() => mailbox.tickMailbox());
  const admission = yield* aggregate(env);
  yield* assert(
    admission.oldestDeliveredAgeMs === null &&
      admission.unsettled.kind === "admitted" &&
      admission.unsettled.overdue &&
      admission.unsettled.episodes === 2,
    "Unhanded admission needed a working reader"
  );
});

const provePause = Effect.fn("Test.provePause")(function* provePause(
  env: Fixture,
  submitted: number
) {
  const agent = env.AGENT.getByName(first);
  const mailbox = env.MAILBOX.getByName(first);
  const desk = env.MAILBOX.getByName("did:web:desk.example.invalid");

  const handed = yield* aggregate(env);
  yield* assert(
    handed.unsettled.kind === "delivered" &&
      !handed.unsettled.overdue &&
      handed.unsettled.episodes === 2,
    "Delivery did not start a fresh receipt clock"
  );

  const overdueAt = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 350_000)
  );

  yield* Effect.promise(() =>
    mailbox.backdateOutstanding("delivered", overdueAt)
  );
  yield* Effect.promise(() => mailbox.tickMailbox());
  yield* Effect.promise(() => mailbox.breakSnapshot());
  yield* Effect.promise(() => agent.makeDue());
  yield* Effect.promise(() => agent.tick());
  const interrupted = yield* Effect.promise(() => agent.evidence());
  yield* checkStatus(env, false);

  yield* assert(
    interrupted.diagnostic[0]?.value === "list" &&
      interrupted.drain[0]?.value === "failed" &&
      interrupted.submissions.length === submitted &&
      (yield* Effect.promise(() => agent.due())) !== null,
    `Incomplete snapshot was treated as authoritative: ${JSON.stringify(interrupted.diagnostic)}`
  );

  for (const [index, delay] of [
    65_000, 195_000, 585_000, 1_755_000, 3_600_000, 3_600_000,
  ].entries()) {
    if (index > 0) {
      yield* Effect.promise(() => agent.makeDue());
      yield* Effect.promise(() => agent.tick());
    }

    const due = yield* Effect.promise(() => agent.deadline());
    yield* assert(
      due <= (yield* Clock.currentTimeMillis) + delay + 5000 &&
        due >= (yield* Clock.currentTimeMillis) + delay - 5000 &&
        (yield* Effect.promise(() => agent.counters())).failures === index + 1,
      "Failure pacing was not durable"
    );

    if (index < 5) {
      yield* Effect.promise(() => agent.wake());
      yield* Effect.promise(() => agent.tick());
      yield* assert(
        (yield* Effect.promise(() => agent.due())) === due,
        "Wake bypassed backoff"
      );
    }
  }

  yield* Effect.promise(() => agent.makeDue());
  yield* Effect.promise(() => agent.tick());
  const paused = yield* Effect.promise(() => agent.counters());
  yield* checkStatus(env, true);
  yield* assert(
    (yield* Effect.promise(() => agent.due())) === null &&
      (yield* Effect.promise(() => mailbox.redeliveries())) === 8 &&
      paused.sent === 3 &&
      paused.queued === 0 &&
      (yield* Effect.promise(() => desk.countMail())) === 3,
    `Unbounded redelivery or missing pause notice: ${JSON.stringify(paused)}`
  );
  yield* Effect.promise(() => mailbox.repairSnapshot());
  yield* Effect.promise(() => agent.wake());
  yield* Effect.promise(() => agent.tick());
  const recovered = yield* Effect.promise(() => agent.counters());
  yield* cleared(env, first, 3);
  yield* assert(
    recovered.pausedSince === 0 &&
      recovered.requests === 13 &&
      recovered.failures === 0 &&
      recovered.sent === 3,
    `Wake lost held mail or counter reset: ${JSON.stringify(recovered)}`
  );

  return yield* Effect.void;
});

const proveNoticeRecovery = Effect.fn("Test.noticeRecovery")(
  function* noticeRecovery(env: Fixture, signing: CryptoKey) {
    const agent = env.AGENT.getByName(first);
    const desk = env.MAILBOX.getByName("did:web:desk.example.invalid");
    yield* Effect.scoped(
      Effect.gen(function* competingReader() {
        yield* agentMailbox(env, first, signing);

        for (let n = 0; n < 6; n += 1) {
          yield* Effect.promise(() => agent.makeDue());
          yield* Effect.promise(() => agent.tick());
        }

        const queued = yield* Effect.promise(() => agent.counters());
        const response = yield* read(env, "status", yield* deskIdentity(env));
        yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            nextDrainAt: Schema.Null,
            paused: Schema.Literal(true),
            pausedSince: Schema.Number,
            queuedNotices: Schema.Literal(1),
          })
        )(yield* Effect.promise(() => response.json()));
        const alarm = Number(yield* Effect.promise(() => agent.due()));
        const now = yield* Clock.currentTimeMillis;
        yield* assert(
          queued.queued === 1 &&
            queued.failures === 6 &&
            alarm >= now + 3_595_000 &&
            alarm <= now + 3_605_000,
          "A competing lease silenced the paused agent"
        );
      })
    );
    yield* Effect.promise(() => agent.tick());
    yield* assert(
      (yield* Effect.promise(() => desk.countMail())) === 4 &&
        (yield* Effect.promise(() => agent.due())) === null,
      "No notice after competing lease released"
    );
    yield* Effect.promise(() => agent.wake());
    yield* Effect.promise(() => agent.makeDue());
    yield* Effect.promise(() => agent.tick());
    yield* Effect.promise(() => agent.crashAtPause());
    yield* Effect.promise(() => agent.tick());
    yield* assert(
      (yield* Effect.promise(() => desk.countMail())) === 5 &&
        (yield* Effect.promise(() => agent.due())) === null,
      "Interrupted sixth drain did not send a notice"
    );
  }
);

const proveGateway = Effect.fn("Test.gateway")(function* gateway(env: Fixture) {
  const peer = env.AGENT.getByName(second);
  yield* Effect.promise(() => peer.exhaustOnSubmission());
  yield* Effect.promise(() => peer.makeDue());
  yield* Effect.promise(() => peer.tick());
  const denied = yield* Effect.promise(() => peer.counters());
  yield* assert(
    denied.calls === 0 && denied.sent === 1 && denied.failures === 0,
    `Denied fetch escaped quota: ${JSON.stringify(denied)}`
  );
  yield* Effect.promise(() => peer.restoreCap());

  const inbox = env.MAILBOX.getByName(first);
  const before = yield* Effect.promise(() => inbox.countMail());

  for (let n = 1; n <= transient.length + 1; n += 1) {
    if (n > 6) {
      yield* Effect.promise(() => peer.wake());
    }

    yield* Effect.promise(() => peer.makeDue());

    if (transient[n - 1] === "silence") {
      yield* Effect.all(
        [
          Effect.promise(() => peer.tick()),
          Effect.gen(function* activity() {
            for (let attempt = 0; attempt < 10; attempt += 1) {
              if ((yield* aggregate(env, second)).drainInProgress) {
                return yield* Effect.void;
              }

              yield* Effect.sleep(10);
            }

            return yield* new TestFailure({
              message: "Drain invisible during gateway request",
            });
          }),
        ],
        { concurrency: 2 }
      );
      yield* assert(
        !(yield* aggregate(env, second)).drainInProgress,
        "Failed drain still active"
      );
    } else {
      yield* Effect.promise(() => peer.tick());
    }

    const status = yield* Effect.promise(() => peer.counters());
    const evidence = yield* Effect.promise(() => peer.evidence());
    const done = n === transient.length + 1;
    yield* assert(
      status.requests === 60 + n &&
        status.calls === n &&
        status.sent === 2 &&
        status.failures === (done ? 0 : Math.min(6, n)) &&
        evidence.submissions.length === 1 &&
        evidence.journal.some(
          ({ value }) =>
            Schema.is(Schema.String)(value) &&
            value.includes(done ? '"acked"' : '"submitted"')
        ) &&
        (yield* Effect.promise(() => inbox.countMail())) ===
          before + Number(done),
      `Gateway outcome ${n}: ${JSON.stringify(status)} ${JSON.stringify(evidence.diagnostic)}`
    );
  }
});

const refusedTarget = Effect.fn("Test.refusedTarget")(function* refusedTarget(
  env: Fixture,
  reason: string,
  code = 409,
  options: Parameters<typeof read>[3] = {}
) {
  const response = yield* read(
    env,
    "dropTarget",
    yield* operatorIdentity(env),
    { did: second, ...options }
  );

  yield* assert(
    response.status === code &&
      response.headers.get("cache-control") === "no-store" &&
      (yield* Effect.promise(() => response.text())) ===
        JSON.stringify({ error: reason }),
    `Expected ${reason} (${code}), got ${response.status}`
  );
});

const targetRouting = Effect.fn("Test.targetRouting")(function* targetRouting(
  env: Fixture
) {
  yield* refusedTarget(env, "NoFailedDrain");
  yield* refusedTarget(env, "InvalidRequest", 400, { did: null });
  yield* refusedTarget(env, "InvalidRequest", 400, { did: "bad" });
  yield* refusedTarget(env, "InvalidRequest", 400, { duplicate: true });
  yield* refusedTarget(env, "NotHosted", 404, {
    did: "did:web:other.example.invalid",
  });
  yield* refusedTarget(env, "AuthRequired", 401, { wrongMethod: true });
  yield* refusedTarget(env, "MethodNotAllowed", 405, { verb: "POST" });
  yield* assert(
    (yield* read(env, "dropTarget", yield* operatorIdentity(env), {
      did: second,
      ordinary: true,
    })).status === 404,
    "Lookup on mailbox-only worker"
  );
  const peer = env.AGENT.getByName(second);
  yield* Effect.promise(() => peer.nextLookup("fail"));
  yield* refusedTarget(env, "MailboxUnavailable", 503);
  yield* Effect.promise(() => peer.nextLookup("busy"));
  yield* refusedTarget(env, "AgentBusy");
});

const lookupTarget = Effect.fn("Test.lookupTarget")(function* lookupTarget(
  env: Fixture,
  stuck: Defs.MessageRefValue
) {
  const operator = yield* operatorIdentity(env);

  const agents = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Tuple([Identity, Identity]))
  )(env.AGENT_IDENTITIES_CREDENTIAL);

  for (const caller of [undefined, ...agents, yield* deskIdentity(env)]) {
    for (const method of ["dropTarget", "drop"] as const) {
      const response = yield* read(
        env,
        method,
        caller,
        method === "drop"
          ? { body: JSON.stringify(stuck), did: second, verb: "POST" }
          : { did: second }
      );

      yield* assert(
        response.status === (caller ? 403 : 401) &&
          (yield* Effect.promise(() => response.text())) ===
            (method === "drop"
              ? ""
              : JSON.stringify({
                  error: caller ? "Forbidden" : "AuthRequired",
                })),
        "Non-operator could inspect or drop a question"
      );
    }
  }

  const response = yield* read(env, "dropTarget", operator, { did: second });
  yield* assert(
    response.status === 200 &&
      response.headers.get("cache-control") === "no-store",
    "Operator could not look up a private target"
  );
  const body = yield* Effect.promise(() => response.text());

  const found = yield* Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        messageId: Schema.String,
        senderDid: Schema.String,
      })
    ),
    { onExcessProperty: "error" }
  )(body);

  yield* assert(
    found.senderDid === stuck.senderDid && found.messageId === stuck.messageId,
    "Wrong submitted question"
  );

  return body;
});

const key = (ref: Defs.MessageRefValue) => `${ref.senderDid}/${ref.messageId}`;

const journalCases = Effect.fn("Test.journalCases")(function* journalCases(
  env: Fixture,
  stuck: Defs.MessageRefValue,
  next: Defs.MessageRefValue,
  race: Defs.MessageRefValue
) {
  const peer = env.AGENT.getByName(second);
  const mailbox = env.MAILBOX.getByName(second);

  const change = (
    op: Parameters<Agent["submission"]>[2],
    to: string,
    from = key(stuck)
  ) => Effect.promise(() => peer.submission(from, to, op));

  const operator = yield* operatorIdentity(env);
  yield* Effect.promise(() => peer.hideJournal(true));
  yield* refusedTarget(env, "MissingJournal");
  yield* assert(
    (yield* read(env, "drop", operator, {
      body: JSON.stringify(stuck),
      did: second,
      verb: "POST",
    })).status === 409,
    "Drop without journal"
  );
  yield* Effect.promise(() => peer.hideJournal(false));

  for (const [op, id] of [
    ["copy", "bad"],
    ["copy", `${key(stuck)}/extra`],
    ["copy", "bad/bad"],
    ["bad", key(race)],
    ["invalid", key(race)],
  ] as const) {
    yield* change(op, id);
    yield* refusedTarget(env, "MalformedJournal");
    yield* change("remove", id);
  }

  yield* change("copy", key(next));
  yield* refusedTarget(env, "AmbiguousTarget");
  yield* change("remove", key(next));
  yield* Effect.promise(() => mailbox.nextLookup("timeout"));
  yield* refusedTarget(env, "MailboxUnavailable", 503);
  yield* Effect.promise(() => mailbox.nextLookup("fail"));
  yield* refusedTarget(env, "MailboxUnavailable", 503);

  const count = yield* change("move", key(race));
  const status = yield* Effect.promise(() => peer.status());
  yield* assert(
    count === 1 &&
      status.consecutiveFailures > 0 &&
      (yield* Effect.promise(() => mailbox.receipt(race.messageId))).state ===
        "delivered",
    "Expected exactly one submitted live target"
  );
  yield* Effect.promise(() => mailbox.nextLookup("settle"));
  yield* refusedTarget(env, "NoDropTarget");
  yield* assert(
    (yield* Effect.promise(() => mailbox.receipt(race.messageId))).state ===
      "failed",
    "Lookup did not race settlement"
  );
  yield* refusedTarget(env, "NoDropTarget");
  yield* change("copy", key(stuck), key(race));
  const body = yield* lookupTarget(env, stuck);
  yield* change("remove", key(race));

  return body;
});

const proveDrop = Effect.fn("Test.proveDrop")(function* proveDrop(
  env: Fixture,
  operator: typeof Identity.Type,
  stuck: Defs.MessageRefValue,
  next: Defs.MessageRefValue,
  race: Defs.MessageRefValue
) {
  const peer = env.AGENT.getByName(second);
  const mailbox = env.MAILBOX.getByName(second);
  const before = yield* Effect.promise(() => peer.counters());
  const originals = yield* Effect.promise(() => peer.evidence());

  for (let i = 1; i <= 6; i += 1) {
    yield* Effect.promise(() => peer.makeDue());
    yield* Effect.promise(() => peer.tick());
    const held = yield* Effect.promise(() => peer.counters());
    yield* assert(
      held.failures === i &&
        held.sent === before.sent + 1 &&
        held.calls === before.calls + i &&
        (yield* Effect.promise(() => peer.evidence())).submissions.length ===
          originals.submissions.length + 1,
      "Bad gateway credential consumed another question"
    );
  }

  const drop = (caller: typeof Identity.Type | undefined, body: string) =>
    read(env, "drop", caller, { body, did: second, verb: "POST" });

  const body = yield* journalCases(env, stuck, next, race);
  yield* assert(
    (yield* read(env, "drop", operator, { did: second })).status === 405,
    "GET dropped mail"
  );
  yield* assert(
    (yield* drop(operator, "{}")).status === 400,
    "Unspecified drop allowed"
  );
  yield* assert(
    (yield* drop(operator, JSON.stringify({ ...stuck, senderDid: second })))
      .status === 409,
    "Wrong sender accepted"
  );
  yield* assert(
    (yield* drop(operator, JSON.stringify(next))).status === 409,
    "Unsubmitted question dropped"
  );
  const paused = yield* Effect.promise(() => peer.status());
  yield* assert(
    paused.paused && paused.pausedSince !== null && paused.lastDrop === null,
    "Six 401s failed to pause"
  );
  yield* assert(
    (yield* drop(operator, body)).status === 200,
    "Operator could not release a stuck question"
  );
  yield* assert(
    (yield* drop(operator, body)).status === 409,
    "Repeated drop affected another question"
  );
  yield* refusedTarget(env, "NoDropTarget");
  const resume = yield* read(env, "status", operator, { did: second });
  yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      lastDrop: Schema.Struct({
        at: Schema.Number,
        reason: Schema.Literal("Operator dropped a stuck question"),
      }),
      nextDrainAt: Schema.Number,
      paused: Schema.Literal(false),
      pausedSince: Schema.Null,
    })
  )(yield* Effect.promise(() => resume.json()));
  const failed = yield* Effect.promise(() => mailbox.receipt(stuck.messageId));
  yield* assert(
    failed.state === "failed" &&
      failed.detail === "Operator dropped a stuck question",
    "Dropped question lost failure receipt"
  );
  yield* Effect.promise(() => peer.makeDue());
  yield* Effect.promise(() => peer.tick());
  const after = yield* Effect.promise(() => peer.counters());
  const evidence = yield* Effect.promise(() => peer.evidence());
  yield* assert(
    after.calls === before.calls + 7 &&
      after.failures === 0 &&
      evidence.submissions.length === originals.submissions.length + 2 &&
      (yield* Effect.promise(() => mailbox.receipt(next.messageId))).state ===
        "acked",
    `Drop failed to unblock later mail: ${JSON.stringify(after)} ${JSON.stringify(evidence.diagnostic)}`
  );
});

const gatewayCases = Effect.fn("Test.gatewayCases")(function* gatewayCases(
  env: Fixture,
  recipient: typeof Identity.Type,
  sender: typeof Identity.Type
) {
  const peer = env.AGENT.getByName(second);

  const outgoing = yield* prepare({
    endpoint: "https://mail.example.invalid",
    own: yield* ownIdentity(recipient),
    peers: [yield* document(sender)],
    serviceDid: env.SERVICE_DID,
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("No outbound HTTP"))
    )
  );

  for (let n = 0; n <= finalErrors.length; n += 1) {
    const question = yield* outgoing.seal(second, "stub gateway", {
      encrypt: true,
    });

    yield* Effect.scoped(
      Effect.gen(function* ask() {
        const client = yield* agentMailbox(
          env,
          first,
          yield* importSigning(recipient)
        );

        yield* client.send(question);
      })
    );

    if (n === 0) {
      yield* proveGateway(env);
      continue;
    }

    yield* Effect.promise(() => peer.makeDue());
    yield* Effect.promise(() => peer.tick());
    const result = yield* Effect.promise(() => peer.evidence());
    yield* assert(
      result.journal.filter(
        ({ value }) =>
          Schema.is(Schema.String)(value) && value.includes('"failed"')
      ).length === n &&
        (yield* Effect.promise(() => peer.counters())).failures === 0,
      "HTTP 400 or provider refusal retried"
    );
  }

  const [stuck, next, race] = yield* Effect.scoped(
    Effect.gen(function* queued() {
      const client = yield* agentMailbox(
        env,
        first,
        yield* importSigning(recipient)
      );

      const reader = yield* agentMailbox(
        env,
        second,
        yield* importSigning(sender)
      );

      const inject = Effect.fnUntraced(function* inject() {
        const question = yield* outgoing.seal(second, "held input", {
          encrypt: true,
        });

        yield* client.send(question);

        const message = yield* Schema.decodeEffect(Defs.MessageRef)({
          messageId: question.aad.messageId,
          senderDid: first,
        });

        yield* reader.inject(message);

        return message;
      });

      const older = yield* inject();
      yield* Effect.sleep(20);
      const newer = yield* inject();
      const mailbox = env.MAILBOX.getByName(second);
      const oldest = yield* Effect.promise(() => mailbox.oldestDeliveredAt());
      yield* assert(
        oldest ===
          (yield* Effect.promise(() => mailbox.receipt(older.messageId))).at &&
          oldest !==
            (yield* Effect.promise(() => mailbox.receipt(newer.messageId))).at,
        "Age measured newest delivery"
      );

      return [older, newer, yield* inject()] as const;
    })
  );

  yield* targetRouting(env);
  yield* proveDrop(env, yield* operatorIdentity(env), stuck, next, race);
});

const archive = Effect.fn("Test.archive")(function* archive(env: Fixture) {
  const did = "did:web:archive.example.invalid";
  const inbox = env.MAILBOX.getByName(did);
  const now = yield* Clock.currentTimeMillis;
  const seed = env.PHASE === "seed";

  if (seed) {
    yield* Effect.promise(() => inbox.ageRow(second, "legacy", "accepted"));
    yield* Effect.promise(() =>
      inbox.ageRow(second, "invalid", "accepted", "not-a-time")
    );
    yield* Effect.promise(() =>
      inbox.ageRow(second, "before", "accepted", "2019-12-31T23:59:59.999Z")
    );
  } else {
    const recovered = yield* Effect.promise(() => inbox.ageAlarm());
    yield* assert(
      recovered !== null &&
        recovered > now + 200_000 &&
        recovered <= now + 300_000,
      "No startup deadline for queued mail"
    );
  }

  const issued = yield* Effect.promise(() =>
    inbox.acquireLease(
      JSON.stringify({
        did,
        expiresAt: stamp(now + 60_000),
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#other",
          kind: "hosted",
          sessionId: did,
        },
      })
    )
  );

  const { generation, leaseId } = yield* Schema.decodeEffect(
    Schema.fromJsonString(Lease.Main)
  )(issued);

  if (!seed) {
    yield* Effect.promise(() =>
      inbox.ageRow(second, "no-receipt", "delivered")
    );
    yield* Effect.promise(() =>
      inbox.ageRow(
        second,
        "bad-delivery",
        "delivered",
        stamp(now - 400_000),
        "not-a-time"
      )
    );
  }

  yield* Effect.promise(() => inbox.tickMailbox());
  const ages = yield* Effect.promise(() => inbox.ages());
  yield* assert(
    ages.oldestDeliveredAgeMs === null &&
      ages.unsettled?.kind === (seed ? null : "admitted") &&
      ages.unsettled.episodes === 0,
    "Invalid or pre-cutoff clocks affected the alarm"
  );

  if (seed) {
    yield* Effect.promise(() => inbox.corruptAge(true));
    yield* Effect.promise(() =>
      inbox.releaseLease(JSON.stringify({ did, generation, leaseId }))
    );
    yield* Effect.promise(() => inbox.corruptAge(false));
    yield* Effect.promise(() =>
      inbox.ageRow(second, "waiting", "queued", stamp(now))
    );
    yield* Effect.promise(() => inbox.forgetAlarm());

    return yield* Effect.void;
  }

  const old = yield* Schema.decodeEffect(Defs.MessageRef)({
    messageId: "3m7x2ka4xv22a",
    senderDid: second,
  });

  yield* Effect.promise(() =>
    inbox.ageRow(second, old.messageId, "accepted", stamp(now - 400_000))
  );
  yield* Effect.promise(() => inbox.tickMailbox());
  yield* Effect.promise(() => inbox.forgetAlarm());

  const refused = yield* Effect.tryPromise(() =>
    inbox.recordSkips([old], leaseId, generation + 1)
  ).pipe(Effect.isFailure);

  yield* assert(refused, "Skip accepted with a stale lease generation");
  const stale = yield* Effect.promise(() => inbox.ages());
  yield* assert(
    stale.unsettled?.overdue === true && stale.unsettled.episodes === 1,
    "Stale reader could hide overdue mail"
  );
  yield* Effect.promise(() => inbox.recordSkips([old], leaseId, generation));
  const rearmed = yield* Effect.promise(() => inbox.ageAlarm());
  const remaining = yield* Effect.promise(() => inbox.ages());
  yield* assert(
    rearmed !== null &&
      rearmed > now + 200_000 &&
      rearmed <= now + 300_000 &&
      remaining.unsettled?.overdue === false &&
      remaining.unsettled.kind === "admitted",
    "Skip needed a lease release to rearm younger mail"
  );

  return yield* Effect.void;
});

const readableHistory = Effect.fn("Test.readableHistory")(
  function* readableHistory(env: Fixture, recipient: typeof Identity.Type) {
    const readable = yield* Effect.scoped(
      Effect.gen(function* list() {
        const client = yield* agentMailbox(
          env,
          first,
          yield* importSigning(recipient)
        );

        return yield* client.pending();
      })
    );

    yield* assert(
      readable.length === 2 &&
        readable[0]?.admittedAt === "2019-12-31T23:59:59.999Z" &&
        readable[1]?.admittedAt === undefined,
      "Old mail was settled or removed"
    );
  }
);

const retrySkipped = Effect.fn("Test.retrySkipped")(function* retrySkipped(
  env: Fixture
) {
  const peer = env.AGENT.getByName(second);
  const inbox = env.MAILBOX.getByName(second);
  yield* Effect.promise(() => inbox.failSkip());
  yield* Effect.promise(() => peer.tick());
  const firstTry = yield* aggregate(env, second);
  yield* assert(
    firstTry.unsettled.kind === "admitted",
    "Skip failure not exercised"
  );
  yield* Effect.promise(() => peer.makeDue());
  yield* Effect.promise(() => peer.tick());
  yield* cleared(env, second, 0);
});

const configure = Effect.fn("Test.configure")(function* configure(
  env: Fixture
) {
  if (env.PHASE !== "restart") {
    yield* checkSetup(env);

    if (env.PHASE !== "seed") {
      return false;
    }
  }

  if (env.PHASE === "seed") {
    yield* proveStatusReader(env);
  }

  yield* archive(env);

  for (const name of ["missing", "invalid", "zero", "unset"]) {
    const disabled = env.AGENT.getByName(name);

    const reason = yield* Effect.promise<ReturnType<Agent["dropTarget"]>>(() =>
      disabled.dropTarget()
    );

    yield* assert(
      reason ===
        (name === "missing" || name === "invalid"
          ? "InvalidWakeSince"
          : "InvalidLimits"),
      "Misconfigured agent reported no target"
    );
    yield* Effect.tryPromise(() => disabled.wake()).pipe(Effect.flip);
    yield* Effect.promise(() => disabled.tick());
    yield* assert(
      (yield* Effect.promise(() => disabled.due())) === null,
      "Disabled agent armed an alarm"
    );
  }

  return true;
});

export default {
  test: flow(
    Effect.fn("Test.hostedActivation")(function* hostedActivation(
      ...[, env]: readonly [controller: unknown, env: Fixture]
    ) {
      if (!(yield* configure(env))) {
        return yield* Effect.void;
      }

      const [recipient, sender] = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Tuple([Identity, Identity]))
      )(env.AGENT_IDENTITIES_CREDENTIAL);

      const agent = env.AGENT.getByName(first);
      const peer = env.AGENT.getByName(second);
      const mailbox = env.MAILBOX.getByName(first);

      const desk = env.MAILBOX.getByName("did:web:desk.example.invalid");

      const mail = yield* prepare({
        endpoint: "https://mail.example.invalid",
        own: yield* ownIdentity(sender),
        peers: [yield* document(recipient)],
        serviceDid: env.SERVICE_DID,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("No outbound HTTP"))
        )
      );

      const signing = yield* importSigning(sender);

      if (env.PHASE === "seed") {
        yield* Effect.scoped(
          Effect.gen(function* sendBatch() {
            const client = yield* agentMailbox(env, second, signing);

            const replyTo = yield* Schema.decodeUnknownEffect(Defs.MessageRef)({
              messageId: "3m7x2ka4xv22a",
              senderDid: first,
            });

            for (let index = 0; index < 14; index += 1) {
              yield* client.send(
                yield* mail.seal(
                  first,
                  `request ${index}`,
                  index < 6 ? { encrypt: true, replyTo } : { encrypt: true }
                )
              );
            }
          })
        );
        yield* assert(
          (yield* Effect.promise(() => mailbox.wakeEvidence())).length === 13,
          "Lost wake evidence retried or changed admission"
        );
        yield* assert(
          (yield* Effect.promise(() => agent.due())) !== null,
          "A sleeping desk blocked the wake"
        );
        const fixture = yield* deskIdentity(env);
        yield* Effect.scoped(
          Effect.gen(function* restartDesk() {
            yield* agentMailbox(
              env,
              fixture.did,
              yield* importSigning(fixture)
            );
            yield* Effect.promise(() => agent.wake());
          })
        );
        yield* Effect.promise(() => mailbox.backdateAdmission());
        const start = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() => agent.tick());
        const batch = yield* Effect.promise(() => agent.evidence());
        const deadline = yield* Effect.promise(() => agent.deadline());
        yield* assert(
          batch.journal.length === 13 &&
            batch.submissions.length === 10 &&
            batch.journal.filter(
              (row) =>
                Schema.is(Schema.String)(row.value) &&
                row.value.includes("pending")
            ).length === 1 &&
            batch.journal.some(
              (row) =>
                row.value ===
                JSON.stringify(
                  Journal.cases.skipped.make({ reason: "before-activation" })
                )
            ),
          `Wrong first batch: ${batch.journal.length} rows, ${batch.submissions.length} submissions, ${JSON.stringify(batch.diagnostic)}`
        );
        const counters = yield* Effect.promise(() => agent.counters());
        yield* assert(
          counters.requests === 10 &&
            counters.sent === 2 &&
            (yield* Effect.promise(() => desk.countMail())) === 2,
          `Unexpected notice or request counts: ${JSON.stringify(counters)}`
        );
        yield* assert(
          deadline >= (Math.floor(start / 86_400_000) + 1) * 86_400_000 &&
            deadline >= start + 60_000 &&
            (yield* Effect.promise(() => agent.due())) === deadline,
          "No delayed continuation"
        );

        yield* Effect.scoped(
          Effect.gen(function* interruptDelivery() {
            const client = yield* agentMailbox(
              env,
              first,
              yield* importSigning(recipient)
            );

            const pending = yield* client.pending();
            const last = pending.at(-1);

            if (!last || pending.length !== 4) {
              return yield* new TestFailure({
                message: "Expected old mail and two fresh questions",
              });
            }

            const { messageId, senderDid } = last.envelope.aad;

            return yield* client.inject(
              yield* Schema.decodeEffect(Defs.MessageRef)({
                messageId,
                senderDid,
              })
            );
          })
        );

        yield* proveAge(env);

        return yield* Effect.void;
      }

      yield* proveAge(env);
      const deadline = yield* Effect.promise(() => agent.deadline());
      yield* assert(
        deadline > (yield* Clock.currentTimeMillis),
        "Restart lost the rate limit"
      );
      yield* Effect.promise(() => agent.wake());
      yield* Effect.promise(() => agent.tick());
      yield* assert(
        (yield* Effect.promise(() => agent.evidence())).submissions.length ===
          10 && (yield* Effect.promise(() => agent.due())) === deadline,
        "Early wake bypassed durable rate"
      );
      yield* Effect.promise(() => agent.makeDue());
      yield* Effect.promise(() => agent.tick());
      const held = yield* Effect.promise(() => agent.counters());
      yield* assert(
        held.requests === 10 && held.sent === 2,
        "Restart reset the budget or repeated a notice"
      );
      yield* assert(
        (yield* Effect.promise(() => agent.evidence())).submissions.length ===
          10,
        "A capped agent submitted new work"
      );
      yield* Effect.promise(() => agent.nextWindow());
      yield* Effect.promise(() => agent.makeDue());
      yield* Effect.promise(() => agent.tick());
      const done = yield* Effect.promise(() => agent.evidence());
      yield* assert(
        (yield* Effect.promise(() => mailbox.redeliveries())) === 2,
        "Restart did not redeliver the injected question"
      );
      yield* assert(
        done.submissions.length === 12 &&
          done.journal.length === 14 &&
          (yield* Effect.promise(() => agent.counters())).requests === 12 &&
          (yield* Effect.promise(() => agent.due())) === null,
        `Continuation did not finish remaining mail after redelivery: ${JSON.stringify(done.diagnostic)}`
      );

      yield* readableHistory(env, recipient);
      yield* retrySkipped(env);
      const replies = yield* Effect.promise(() => peer.evidence());
      yield* cleared(env, first, 1);
      yield* Effect.promise(() =>
        desk.backdateOutstanding("accepted", "2021-01-01T00:00:00.000Z")
      );
      yield* Effect.promise(() => desk.tickMailbox());
      yield* assert(
        replies.submissions.length === 0 &&
          replies.journal.length === 12 &&
          replies.journal.every(
            (row) =>
              row.value ===
              JSON.stringify(
                Journal.cases.skipped.make({ reason: "auto-reply" })
              )
          ) &&
          (yield* Effect.promise(() => agent.due())) === null,
        "The peer answered an automated reply"
      );

      yield* Effect.scoped(
        Effect.gen(function* injectAnother() {
          const question = yield* mail.seal(first, "after pause", {
            encrypt: true,
          });

          const senderClient = yield* agentMailbox(env, second, signing);
          yield* senderClient.send(question);
          yield* unhanded(env);

          const reader = yield* agentMailbox(
            env,
            first,
            yield* importSigning(recipient)
          );

          yield* reader.inject(
            yield* Schema.decodeEffect(Defs.MessageRef)({
              messageId: question.aad.messageId,
              senderDid: second,
            })
          );
        })
      );
      yield* provePause(env, done.submissions.length);
      yield* proveNoticeRecovery(env, yield* importSigning(recipient));

      yield* gatewayCases(env, recipient, sender);

      return yield* Effect.void;
    }),
    Effect.scoped,
    Effect.runPromise
  ),
};
