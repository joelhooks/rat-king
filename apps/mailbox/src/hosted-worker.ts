// @effect-diagnostics globalFetch:off -- Composition root supplies the sole outbound transport, guarded inside the model adapter.
/* oxlint-disable typescript/promise-function-async -- Direct RPC and Worker fetch boundaries. */
import { makeHostedAgent } from "@rat-king/agent-runtime/hosted";
import type { HostedBindings } from "@rat-king/agent-runtime/hosted";
import * as DropTarget from "@rat-king/lexicon/agent.dropTarget";
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, Effect, Layer, Schema } from "effect";

import { hostedAdapter, resolveDeskName } from "./agent-mailbox.ts";
import { authenticate } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { didAllowlist, documentsLayer } from "./documents.ts";
import { replayLayer } from "./replay.ts";
import worker, { Mailbox as BaseMailbox } from "./worker.ts";

export const Agent = makeHostedAgent<Bindings & HostedBindings>({
  ...hostedAdapter,
  outbound: globalThis.fetch.bind(globalThis),
});

export class Mailbox extends BaseMailbox {
  isDelivered(message: Pick<Defs.MessageRefValue, "senderDid" | "messageId">) {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT 1 FROM messages WHERE sender=? AND tid=? AND json_extract(value,'$.current.state')='delivered'",
      message.senderDid,
      message.messageId
    );

    return row !== undefined;
  }

  oldestDeliveredAt() {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT MIN(json_extract(value,'$.current.recordedAt')) AS oldest FROM messages WHERE json_extract(value,'$.current.state')='delivered'"
    );

    return Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(row?.oldest);
  }
}

export { AuthTokens, Issuer, Desk } from "./worker.ts";

interface HostedEnv extends Bindings {
  readonly AGENT: DurableObjectNamespace<InstanceType<typeof Agent>>;
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const statusMethod = "sh.mschf.ratking.agent.status";

const checkMethod = "sh.mschf.ratking.agent.checkActivation";

const dropMethod = "sh.mschf.ratking.agent.drop";

const headers = { "cache-control": "no-store" };

const refuse = (status: number) => new Response(null, { headers, status });

const lookup = Effect.fn("Hosted.dropTarget")(function* lookup(
  env: HostedEnv,
  url: URL
) {
  const params = yield* DropTarget.decodeParams([
    ...url.searchParams.entries(),
  ]).pipe(Effect.orElseSucceed(() => null));

  if (!params || url.searchParams.getAll("did").length !== 1) {
    return refuse(400);
  }

  const { did } = params;

  const message = yield* Effect.tryPromise(() =>
    env.AGENT.getByName(did).dropTarget()
  );

  if (
    !message ||
    !(yield* Effect.tryPromise(() =>
      env.MAILBOX.getByName(did).isDelivered(message)
    ))
  ) {
    return Response.json({ error: "NoDropTarget" }, { headers, status: 409 });
  }

  const { messageId, senderDid } = message;

  return Response.json(
    yield* Schema.encodeEffect(DropTarget.Output)({ messageId, senderDid }),
    { headers }
  );
});

const hostedRequest = Effect.fn("Hosted.request")(
  function* hostedRequest(
    request: Request,
    env: HostedEnv,
    url: URL,
    nsid: string
  ) {
    if (request.method !== (nsid === dropMethod ? "POST" : "GET")) {
      return refuse(405);
    }

    const caller = yield* authenticate({
      audience: `${env.SERVICE_DID}#mailbox`,
      authorization: request.headers.get("authorization"),
      now: yield* Clock.currentTimeMillis,
      nsid,
    }).pipe(
      Effect.provide(Layer.merge(documentsLayer(env), replayLayer(env))),
      Effect.orElseSucceed(() => null)
    );

    if (caller === null) {
      return refuse(401);
    }

    if (!didAllowlist(env.OPERATOR_DIDS).includes(caller)) {
      const desk = env.AGENT_NOTICE_DESK;

      if (
        nsid === dropMethod ||
        nsid === DropTarget.Method.nsid ||
        desk === undefined ||
        caller !==
          (yield* resolveDeskName(env, desk).pipe(
            Effect.orElseSucceed(() => null)
          ))
      ) {
        return refuse(403);
      }
    }

    const did = url.searchParams.get("did");

    const hosts = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Array(Schema.String))
    )(env.HOSTED_AGENTS);

    if (did === null || !hosts.includes(did)) {
      return refuse(404);
    }

    if (nsid === DropTarget.Method.nsid) {
      return yield* lookup(env, url);
    }

    const agent = env.AGENT.getByName(did);

    if (nsid === dropMethod) {
      const message = yield* Effect.tryPromise(() => request.json()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Defs.MessageRef, {
            onExcessProperty: "error",
          })
        ),
        Effect.orElseSucceed(() => null)
      );

      if (!message) {
        return refuse(400);
      }

      const dropped = yield* Effect.tryPromise(() => agent.drop(message));

      return dropped
        ? Response.json({ dropped: true }, { headers })
        : refuse(409);
    }

    if (nsid === checkMethod) {
      const result = yield* Effect.tryPromise(() => agent.checkActivation());

      return Response.json({ ready: result.ready }, { headers });
    }

    const status = yield* Effect.tryPromise(() => agent.status());

    const oldest = yield* Effect.tryPromise(() =>
      env.MAILBOX.getByName(did).oldestDeliveredAt()
    );

    const oldestDeliveredAgeMs =
      oldest === null
        ? null
        : Math.max(0, (yield* Clock.currentTimeMillis) - Date.parse(oldest));

    return Response.json(
      {
        consecutiveFailures: status.consecutiveFailures,
        lastDrop: status.lastDrop,
        nextDrainAt: status.nextDrainAt,
        oldestDeliveredAgeMs,
        paused: status.paused,
        pausedSince: status.pausedSince,
        queuedNotices: status.queuedNotices,
        requestsToday: status.requestsToday,
      },
      { headers }
    );
  },
  Effect.catchCause(() => Effect.succeed(refuse(503)))
);

export default {
  ...worker,
  fetch: (
    request: Request,
    env: HostedEnv,
    context?: Pick<ExecutionContext, "waitUntil">
  ) => {
    const url = new URL(request.url);

    for (const nsid of [
      statusMethod,
      checkMethod,
      dropMethod,
      DropTarget.Method.nsid,
    ]) {
      if (url.pathname === `/xrpc/${nsid}`) {
        return Effect.runPromise(hostedRequest(request, env, url, nsid));
      }
    }

    return worker.fetch(request, env, context);
  },
};
