import { HarnessFailure } from "@rat-king/agent-runtime";
import type {
  HostedAdapter,
  HostedBindings,
} from "@rat-king/agent-runtime/hosted";
import { AgentMailbox } from "@rat-king/agent-runtime/mailbox-loop";
import type { LoopMailbox } from "@rat-king/agent-runtime/mailbox-loop";
// @effect-diagnostics asyncFunction:off -- Local response.json Promise interface.
/* oxlint-disable typescript/promise-function-async, promise/prefer-await-to-callbacks -- Local DO RPC and Request parsing adapters. */
import { EnvelopeFailure } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import * as RuntimeLease from "@rat-king/lexicon/runtime.lease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { base64url, DidResolver, serviceToken } from "@rat-king/mailbox-client";
import { Clock, DateTime, Effect, Schema } from "effect";

import type { SnapshotCache } from "./agent-snapshot.ts";
import { pendingSnapshot } from "./agent-snapshot.ts";
import type { Bindings } from "./bindings.ts";
import { configuredDocuments, documentsLayer } from "./documents.ts";
import type { HostedMailboxBindings } from "./hosted-worker.ts";
import {
  AgentName,
  DidTemplate,
  issuerInstance,
  nameDid,
} from "./issuer-policy.ts";
import { fetchRequest } from "./worker.ts";

export const resolveAgentKey =
  (env: Bindings) =>
  (did: string, keyId: string, purpose: "authentication" | "keyAgreement") =>
    Effect.gen(function* resolveKey() {
      const resolver = yield* DidResolver;

      return yield* resolver.resolve(did, keyId, purpose);
    }).pipe(
      Effect.provide(documentsLayer(env)),
      Effect.mapError(
        () => new EnvelopeFailure({ reason: "Unauthorized agent envelope key" })
      )
    );

const rpc = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: () =>
      new HarnessFailure({ operation, reason: "Local mailbox RPC failed" }),
    try: run,
  });

export const resolveDeskName = Effect.fn("AgentMailbox.noticeDesk")(
  function* resolveNoticeDesk(env: Bindings, name: string) {
    const validated = yield* Schema.decodeEffect(AgentName)(name);
    const { ISSUER: issuers, ISSUER_DID_TEMPLATE: template } = env;

    const bound =
      issuers === undefined
        ? undefined
        : yield* rpc("notice.resolve", () =>
            issuers.getByName(issuerInstance).lookupName(validated)
          );

    if (bound !== undefined) {
      return bound;
    }

    if (Schema.is(DidTemplate)(template)) {
      const candidate = nameDid(template, validated);

      if (configuredDocuments(env).some(({ id }) => id === candidate)) {
        return candidate;
      }
    }

    return yield* new HarnessFailure({
      operation: "notice.resolve",
      reason: "Unknown notice desk",
    });
  },
  Effect.mapError(
    () =>
      new HarnessFailure({
        operation: "notice.resolve",
        reason: "Cannot resolve notice desk",
      })
  )
);

export const resolveNoticeDesk = Effect.fn("AgentMailbox.liveDesk")(
  function* liveDesk(env: Bindings, name: string) {
    const did = yield* resolveDeskName(env, name);

    const status = yield* rpc("notice.standing", () =>
      env.MAILBOX.getByName(did).standing()
    );

    if (
      !status.exists ||
      status.retirement !== undefined ||
      status.leaseExpiresAt <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* new HarnessFailure({
        operation: "notice.standing",
        reason: "Notice desk is not live",
      });
    }

    return did;
  }
);

interface LocalListParams {
  afterSeq: number;
  recipientDid: string;
  cursor?: string;
}

const expiresAt = (now: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now + 60_000));

const localClient = (env: Bindings, did: string, signing: CryptoKey) =>
  Effect.fn("AgentMailbox.xrpc")(
    function* xrpc(
      nsid: string,
      input?: typeof Send.Input.Encoded | typeof Ack.Input.Encoded,
      params?: LocalListParams
    ) {
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

      const token = yield* serviceToken(
        {
          aud: `${env.SERVICE_DID}#mailbox`,
          exp: now + 60,
          iat: now,
          iss: did,
          jti: base64url(crypto.getRandomValues(new Uint8Array(16))),
          lxm: nsid,
        },
        signing
      );

      const url = new URL(`https://mailbox.example.invalid/xrpc/${nsid}`);

      for (const [key, value] of Object.entries(params ?? {})) {
        url.searchParams.set(key, String(value));
      }

      const init: RequestInit = {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: input === undefined ? "GET" : "POST",
      };

      if (input !== undefined) {
        init.body = JSON.stringify(input);
      }

      const response = yield* fetchRequest(new Request(url, init), env);

      if (!response.ok) {
        return yield* new HarnessFailure({
          operation: `${nsid}:${response.status}`,
          reason: `Local XRPC refused: ${response.status}`,
        });
      }

      return yield* rpc(nsid, async () => {
        const data: unknown = await response.json();

        return data;
      });
    },
    Effect.mapError((error) =>
      Schema.is(HarnessFailure)(error)
        ? error
        : new HarnessFailure({
            operation: "xrpc",
            reason: "Authenticated local XRPC failed",
          })
    )
  );

export const noticeSender = (
  env: Bindings,
  did: string,
  signing: CryptoKey
): Pick<LoopMailbox, "send"> => ({
  send: Effect.fn("AgentMailbox.notice")(
    function* send(envelope) {
      const body = yield* Schema.encodeEffect(Send.Input)(
        Send.Input.make({ envelope })
      );

      const output = yield* localClient(
        env,
        did,
        signing
      )(Send.Method.nsid, body);

      yield* Schema.decodeUnknownEffect(Send.Output)(output);
    },
    Effect.mapError(
      () =>
        new HarnessFailure({
          operation: "notice",
          reason: "Notice admission unavailable",
        })
    )
  ),
});

export const agentMailbox = (
  env: HostedMailboxBindings,
  did: string,
  signing: CryptoKey,
  cache?: SnapshotCache
) =>
  Effect.gen(function* mailboxAdapter() {
    const stub = env.MAILBOX.getByName(did);

    const acquire = yield* Schema.decodeUnknownEffect(Acquire.Input)({
      did,
      expiresAt: expiresAt(yield* Clock.currentTimeMillis),
      harness: {
        $type: "sh.mschf.ratking.runtime.lease#other",
        kind: "hosted",
        sessionId: did,
      },
    });

    let lease = yield* Effect.acquireRelease(
      rpc("lease.acquire", () =>
        stub.acquireLease(JSON.stringify(acquire))
      ).pipe(
        Effect.flatMap(
          Schema.decodeEffect(Schema.fromJsonString(RuntimeLease.Main))
        )
      ),
      (owned) =>
        Schema.decodeUnknownEffect(Release.Input)({
          did,
          generation: owned.generation,
          leaseId: owned.leaseId,
        }).pipe(
          Effect.flatMap((input) =>
            rpc("lease.release", () => stub.releaseLease(JSON.stringify(input)))
          ),
          Effect.ignore
        )
    );

    const renew = Effect.fn("AgentMailbox.renew")(
      function* renew() {
        const input = yield* Schema.decodeUnknownEffect(Renew.Input)({
          did,
          expiresAt: expiresAt(yield* Clock.currentTimeMillis),
          generation: lease.generation,
          leaseId: lease.leaseId,
        });

        lease = yield* rpc("lease.renew", () =>
          stub.renewLease(JSON.stringify(input))
        ).pipe(
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(RuntimeLease.Main))
          )
        );
      },
      Effect.mapError(
        () =>
          new HarnessFailure({
            operation: "lease.renew",
            reason: "Cannot renew runtime lease",
          })
      )
    );

    const xrpc = localClient(env, did, signing);
    const skipped: Pick<Defs.MessageRefValue, "senderDid" | "messageId">[] = [];
    yield* Effect.addFinalizer(() =>
      skipped.length === 0
        ? Effect.void
        : rpc("skip", () =>
            stub.recordSkips(skipped, lease.leaseId, lease.generation)
          ).pipe(
            Effect.timeout("5 seconds"),
            Effect.catchCause(() =>
              Effect.logWarning(
                "Hosted skip evidence unavailable; retry on next drain"
              )
            )
          )
    );

    return AgentMailbox.of({
      ack: Effect.fn("AgentMailbox.ack")(
        function* ack(message) {
          yield* renew();

          const input = yield* Schema.decodeUnknownEffect(
            Schema.toType(Ack.Input)
          )({
            generation: lease.generation,
            leaseId: lease.leaseId,
            message,
            recipientDid: did,
          });

          yield* xrpc(
            Ack.Method.nsid,
            yield* Schema.encodeEffect(Ack.Input)(input)
          ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Ack.Output)));
        },
        Effect.mapError((error) =>
          Schema.is(HarnessFailure)(error)
            ? error
            : new HarnessFailure({
                operation: "ack",
                reason: "Cannot acknowledge agent input",
              })
        )
      ),
      fail: Effect.fn("AgentMailbox.fail")(function* fail(message, reason) {
        yield* renew();
        yield* rpc("fail", () =>
          stub.settle(message.senderDid, message.messageId, "fail", reason)
        );
      }),
      inject: Effect.fn("AgentMailbox.inject")(function* inject(message) {
        yield* renew();

        const receipt = yield* rpc("inject", () =>
          stub.inject(
            message.senderDid,
            message.messageId,
            lease.leaseId,
            lease.generation
          )
        ).pipe(
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(Defs.Receipt))
          ),
          Effect.mapError(
            () =>
              new HarnessFailure({
                operation: "inject",
                reason: "Local mailbox RPC failed",
              })
          )
        );

        if (receipt.state === "expired") {
          return yield* new HarnessFailure({
            operation: "inject",
            reason: "Expired message",
          });
        }

        return yield* Effect.void;
      }),
      keepAlive: Effect.sleep("30 seconds").pipe(
        Effect.andThen(renew()),
        Effect.forever
      ),
      pending: () =>
        pendingSnapshot(
          did,
          (cursor, afterSeq) =>
            xrpc(
              List.Method.nsid,
              undefined,
              cursor === undefined
                ? { afterSeq, recipientDid: did }
                : { afterSeq, cursor, recipientDid: did }
            ),
          cache
        ).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (cache) {
                delete cache.prefix;
              }
            })
          )
        ),
      send: Effect.fn("AgentMailbox.send")(
        function* send(envelope) {
          yield* renew();

          const decoded = Send.Input.make({
            envelope,
            generation: lease.generation,
            leaseId: lease.leaseId,
          });

          yield* xrpc(
            Send.Method.nsid,
            yield* Schema.encodeEffect(Send.Input)(decoded)
          ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Send.Output)));
        },
        Effect.mapError(
          () =>
            new HarnessFailure({
              operation: "send",
              reason: "Cannot admit agent reply",
            })
        )
      ),
      skipped: ({ senderDid, messageId }) => {
        skipped.push({ messageId, senderDid });
      },
    } satisfies LoopMailbox);
  }).pipe(
    Effect.mapError((error) =>
      Schema.is(HarnessFailure)(error)
        ? error
        : new HarnessFailure({
            operation: "lease.acquire",
            reason: "Runtime lease unavailable",
          })
    )
  );

export const hostedAdapter: Omit<
  HostedAdapter<HostedMailboxBindings & HostedBindings>,
  "outbound"
> = {
  desk: resolveDeskName,
  liveDesk: resolveNoticeDesk,
  mailbox: () => {
    const cache = {};

    return (env, did, signing) => agentMailbox(env, did, signing, cache);
  },
  noticeSender,
  resolve: resolveAgentKey,
};
