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
import { validLease } from "./lease.ts";
import { replayLayer } from "./replay.ts";
import { MailboxStore } from "./store.ts";
import { unsettledAlarm } from "./unsettled.ts";
import worker, { Mailbox as BaseMailbox } from "./worker.ts";

export const Agent = makeHostedAgent<HostedMailboxBindings & HostedBindings>({
  ...hostedAdapter,
  outbound: globalThis.fetch.bind(globalThis),
});

export interface HostedMailboxBindings extends Bindings {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

export class Mailbox extends BaseMailbox {
  private readonly age;
  protected override readonly answersPing = false;
  protected override readonly extraDeadline;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.age = unsettledAlarm(ctx, env);
    const timer = this.age;
    this.extraDeadline = timer?.deadline;

    if (timer) {
      void ctx.blockConcurrencyWhile(() =>
        Effect.runPromise(
          Effect.gen(function* recoverDeadline() {
            const scheduled = yield* Effect.promise(() =>
              ctx.storage.getAlarm()
            );

            const due = timer.deadline(yield* Clock.currentTimeMillis, false);

            if (
              Number.isFinite(due) &&
              (scheduled === null || due < scheduled)
            ) {
              yield* Effect.promise(() => ctx.storage.setAlarm(due));
            }
          })
        )
      );
    }
  }

  recordSkips(
    messages: readonly Pick<Defs.MessageRefValue, "senderDid" | "messageId">[],
    leaseId: string,
    generation: number
  ) {
    const timer = this.age;

    return Effect.runPromise(
      Effect.gen(function* markSkipped() {
        const store = yield* MailboxStore;
        const now = yield* Clock.currentTimeMillis;

        yield* store.transaction((tx) => {
          validLease(tx, { generation, leaseId }, now);
          timer?.skip(messages);
        });
      }).pipe(Effect.provide(this.store))
    );
  }

  ages() {
    const now = Effect.runSync(Clock.currentTimeMillis);
    const oldest = this.oldestDeliveredAt();

    return {
      oldestDeliveredAgeMs:
        oldest === null ? null : Math.max(0, now - Date.parse(oldest)),
      unsettled: this.age?.status(now),
    };
  }

  deliveredTargets(
    messages: readonly Pick<Defs.MessageRefValue, "senderDid" | "messageId">[]
  ) {
    return Promise.resolve(
      messages.filter((message) => this.isDelivered(message)).slice(0, 2)
    );
  }

  private isDelivered(
    message: Pick<Defs.MessageRefValue, "senderDid" | "messageId">
  ) {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT 1 FROM messages WHERE sender=? AND tid=? AND json_extract(value,'$.current.state')='delivered'",
      message.senderDid,
      message.messageId
    );

    return row !== undefined;
  }

  oldestDeliveredAt() {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT MIN(strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(value,'$.current.recordedAt'))) AS oldest FROM messages WHERE json_extract(value,'$.current.state')='delivered'"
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

const denied = (status: number, error: DropTarget.KnownError) =>
  Response.json({ error }, { headers, status });

const callerFor = Effect.fn("Hosted.caller")(function* callerFor(
  request: Request,
  env: HostedEnv,
  nsid: string
) {
  return yield* authenticate({
    audience: `${env.SERVICE_DID}#mailbox`,
    authorization: request.headers.get("authorization"),
    now: yield* Clock.currentTimeMillis,
    nsid,
  }).pipe(
    Effect.provide(Layer.merge(documentsLayer(env), replayLayer(env))),
    Effect.orElseSucceed(() => null)
  );
});

const hostedDids = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

const lookup = Effect.fn("Hosted.dropTarget")(
  function* lookup(request: Request, env: HostedEnv, url: URL) {
    if (request.method !== DropTarget.Method.method) {
      return denied(405, "MethodNotAllowed");
    }

    const caller = yield* callerFor(request, env, DropTarget.Method.nsid);

    if (caller === null) {
      return denied(401, "AuthRequired");
    }

    if (
      caller === env.AGENT_STATUS_READER_DID ||
      !didAllowlist(env.OPERATOR_DIDS).includes(caller)
    ) {
      return denied(403, "Forbidden");
    }

    const params = yield* DropTarget.decodeParams([
      ...url.searchParams.entries(),
    ]).pipe(Effect.orElseSucceed(() => null));

    if (!params || url.searchParams.getAll("did").length !== 1) {
      return denied(400, "InvalidRequest");
    }

    const { did } = params;
    const hosts = yield* hostedDids(env.HOSTED_AGENTS);

    if (!hosts.includes(did)) {
      return denied(404, "NotHosted");
    }

    const result = yield* Effect.tryPromise<
      ReturnType<InstanceType<typeof Agent>["dropTarget"]>
    >(() => env.AGENT.getByName(did).dropTarget());

    if (Schema.is(Schema.Literals(DropTarget.KnownErrors))(result)) {
      return denied(409, result);
    }

    const [message, other] = yield* Effect.tryPromise(() =>
      env.MAILBOX.getByName(did).deliveredTargets(result.candidates)
    );

    if (!message || other) {
      return denied(409, other ? "AmbiguousTarget" : "NoDropTarget");
    }

    const { messageId, senderDid } = message;

    return Response.json(
      yield* Schema.encodeEffect(DropTarget.Output)({ messageId, senderDid }),
      { headers }
    );
  },
  Effect.timeout("5 seconds"),
  Effect.catchCause(() => Effect.succeed(denied(503, "MailboxUnavailable")))
);

const singleStatusTarget = (url: URL, hosts: readonly string[]) =>
  url.searchParams.getAll("did").length === 1 &&
  hosts.length === 1 &&
  hosts[0] === url.searchParams.get("did");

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

    const caller = yield* callerFor(request, env, nsid);

    if (caller === null) {
      return refuse(401);
    }

    const did = url.searchParams.get("did");
    const hosts = yield* hostedDids(env.HOSTED_AGENTS);

    if (caller === env.AGENT_STATUS_READER_DID) {
      if (
        nsid !== statusMethod ||
        didAllowlist(env.OBSERVER_DIDS).includes(caller) ||
        !singleStatusTarget(url, hosts)
      ) {
        return refuse(403);
      }
    } else if (!didAllowlist(env.OPERATOR_DIDS).includes(caller)) {
      const desk = env.AGENT_NOTICE_DESK;

      if (
        nsid === dropMethod ||
        desk === undefined ||
        caller !==
          (yield* resolveDeskName(env, desk).pipe(
            Effect.orElseSucceed(() => null)
          ))
      ) {
        return refuse(403);
      }
    }

    if (did === null || !hosts.includes(did)) {
      return refuse(404);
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

    const mailbox = env.MAILBOX.getByName(did);

    const { oldestDeliveredAgeMs, unsettled } = yield* Effect.tryPromise(() =>
      mailbox.ages()
    );

    if (!unsettled) {
      return refuse(503);
    }

    return Response.json(
      {
        consecutiveFailures: status.consecutiveFailures,
        drainInProgress: status.drainInProgress,
        lastDrop: status.lastDrop,
        nextDrainAt: status.nextDrainAt,
        oldestDeliveredAgeMs,
        paused: status.paused,
        pausedSince: status.pausedSince,
        queuedNotices: status.queuedNotices,
        requestsToday: status.requestsToday,
        unsettled,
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

    if (url.pathname === DropTarget.Method.path) {
      return Effect.runPromise(lookup(request, env, url));
    }

    for (const nsid of [statusMethod, checkMethod, dropMethod]) {
      if (url.pathname === `/xrpc/${nsid}`) {
        return Effect.runPromise(hostedRequest(request, env, url, nsid));
      }
    }

    return worker.fetch(request, env, context);
  },
};
