import { AsyncLocalStorage } from "node:async_hooks";

import { EnvelopeFailure } from "@rat-king/envelope/failure";
import { openPlaintext } from "@rat-king/envelope/signed";
import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as DocumentBackfills from "@rat-king/lexicon/admin.listDocumentBackfills";
import * as PutDocument from "@rat-king/lexicon/admin.putDidDocument";
import * as SeedFromMailbox from "@rat-king/lexicon/admin.seedFromMailbox";
import * as AttentionStatus from "@rat-king/lexicon/attention.status";
import * as Defs from "@rat-king/lexicon/defs";
import * as DeskInbox from "@rat-king/lexicon/desk.inbox";
import * as DeskPending from "@rat-king/lexicon/desk.pending";
import * as DeskReplyFor from "@rat-king/lexicon/desk.replyFor";
import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as ListRetired from "@rat-king/lexicon/identity.listRetired";
import * as ListRoles from "@rat-king/lexicon/identity.listRoles";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
/* oxlint-disable promise/prefer-await-to-callbacks, typescript/promise-function-async -- Effect adapters require lazy Promise thunks, not callback-style control flow. */
import { MailboxServer, serverLayer } from "@rat-king/lexicon/mailbox-server";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as Deliver from "@rat-king/lexicon/mailbox.deliver";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Presence from "@rat-king/lexicon/mailbox.getPresence";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import * as NameHealth from "@rat-king/lexicon/mailbox.nameHealth";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Subscribe from "@rat-king/lexicon/mailbox.subscribe";
import * as SubscribeTraffic from "@rat-king/lexicon/mailbox.subscribeTraffic";
import * as Runtime from "@rat-king/lexicon/runtime";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import * as Resolve from "@rat-king/lexicon/runtime.resolveLease";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { DurableObject } from "cloudflare:workers";
import { Cause, Clock, Duration, Effect, Layer, Option, Schema } from "effect";

import { defaultStatus } from "../../../packages/mailbox-client/src/attention.ts";
import { PayloadJson } from "../../../packages/mailbox-client/src/payload.ts";
import { AttentionDirectory } from "./attention-directory.ts";
import { attentionMethods, attentionRequest } from "./attention-http.ts";
import { authenticate, authenticateClaims, DidResolver } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { bundle } from "./bundle.ts";
import {
  ackNameState,
  applyNameTicket,
  pendingNameState,
  standingState,
} from "./cell-name-state.ts";
import {
  DelegatedCopy,
  DelegationTransport,
  acceptDelegated,
  flushDelegations,
} from "./delegation.ts";
import { deskMethods } from "./desk.ts";
import { deviceMethods, deviceRequest, runDevice } from "./device-http.ts";
import { seedFromMailbox } from "./directory-backfill.ts";
import {
  documentsJson,
  documentsLayer,
  checkRecipientRegistration,
  didAllowlist,
  peerDocument,
  configuredDocuments,
  directoryDocuments,
} from "./documents.ts";
import {
  logFailure,
  logSocketClaimsFailure,
  respondToFailure,
} from "./failure-log.ts";
import type { FailureScope } from "./failure-log.ts";
import { errorResponse, failure, unavailable } from "./failure.ts";
import { wakeHosted } from "./hosted-wake.ts";
import { inboxMethods, inboxRequest, runInbox } from "./inbox-http.ts";
import { issuerInstance } from "./issuer-object.ts";
import { issuerMethods } from "./issuer.ts";
import { jsonBody } from "./json-body.ts";
import { jsonResponse } from "./json-response.ts";
import { validLease } from "./lease.ts";
import {
  directoryMode,
  isDirectoryMethod,
  retiredOutput,
} from "./list-names.ts";
import {
  Caller,
  mailboxHandlers,
  deliverMessage,
  storeDocument,
  LeaseAuthority,
  leaseLayer,
} from "./mailbox.ts";
import { nameHealthReaders, nameHealthRequest } from "./name-health-http.ts";
import { nameHealth } from "./name-health.ts";
import { seedNameStateNsid } from "./name-state-seed.ts";
import { NameState, Ticket, TicketReply } from "./name-state.ts";
import { mailboxCall } from "./name-tickets.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import {
  observeIssuerRead,
  lookupReach,
  withLookupBindings,
} from "./peer-lookup-dispatch.ts";
import type { LookupDispatchObservation } from "./peer-lookup-dispatch.ts";
import {
  armCheckMillis,
  faultLookupCapture,
  finishLookupEvidence,
  lookupTag,
  newLookupTrace,
} from "./peer-lookup-evidence.ts";
import type {
  LookupEvidenceWriter,
  LookupTrace,
  PeerLookupClaimValue,
  PeerLookupTag,
} from "./peer-lookup-evidence.ts";
import {
  isLookupEvidenceAdmin,
  peerLookupAdmin,
  peerLookupOperatorDocuments,
} from "./peer-lookup-http.ts";
import { replayLayer } from "./replay.ts";
import { confirmResolution } from "./resolution.ts";
import {
  isoTime,
  markRetired,
  presenceOf,
  repointRetirement,
  standingOf,
} from "./retirement.ts";
import { SenderFence } from "./sender-fence.ts";
import {
  beforeDeadline,
  refuseSignIn,
  signInRefusal,
  SLOW_CHECK,
  uncheckedSignIn,
} from "./sign-in-refusal.ts";
import {
  PING_INTERVAL_MS,
  SocketAttachment,
  pingFrame,
  sendIfOpen,
  socketStep,
  socketCodes,
} from "./socket.ts";
import type { SocketAttachmentValue } from "./socket.ts";
import { sqliteStore } from "./sqlite.ts";
import type { Sql } from "./sqlite.ts";
import { MailboxStore, Retirement, storageOperation } from "./store.ts";
import type { LeaseValue, Event } from "./store.ts";
import { TerminalDelivery, terminalLayer } from "./terminal.ts";
import { trafficRequest } from "./traffic-http.ts";
import { trafficSockets } from "./traffic-socket.ts";
import {
  appendTraffic,
  listTraffic,
  pendingTraffic,
  TrafficOutboxEntry,
  trafficDid,
  trafficPermission,
  trafficWatermark,
} from "./traffic-store.ts";
import { lastTurnStart } from "./turn-starts.ts";
import { leftUnread } from "./waiting.ts";

const ordinaryCaller = (env: Bindings, issuer: string) =>
  issuer === env.AGENT_STATUS_READER_DID
    ? Effect.fail(failure("Forbidden", 403))
    : Effect.void;

const TurnStartKey = Schema.Struct({
  did: Schema.String,
  name: Schema.String,
  session: Schema.String,
});

const withTurnStart = Effect.fn("Mailbox.withTurnStart")(
  function* withTurnStart(
    env: Bindings,
    params: NameHealth.ParamsValue,
    result: NameHealth.OutputValue
  ) {
    const { lease } = result;
    const now = yield* Clock.currentTimeMillis;

    if (lease === undefined || Date.parse(lease.expiresAt) <= now) {
      return result;
    }

    const at = yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () =>
        env.MAILBOX.getByName(trafficDid).readLastTurnStart(
          JSON.stringify({
            did: params.recipientDid,
            name: params.name,
            session: lease.holder,
          })
        ),
    }).pipe(Effect.orElseSucceed(() => null));

    return at === null || at === undefined
      ? result
      : yield* Schema.decodeUnknownEffect(NameHealth.Output)({
          ...result,
          lastTurnStartedAt: at,
        });
  }
);

export { bundle } from "./bundle.ts";

const unknownPosition = () => ({});

const RouteResult = Schema.Struct({
  body: Schema.String,
  replayed: Schema.optionalKey(Schema.Boolean),
  seq: Schema.optionalKey(Schema.Int),
  status: Schema.Int,
});

const ListPosition = Schema.Struct({ afterSeq: Schema.Int });

const MessagePosition = Schema.Struct({
  message: Schema.Struct({
    messageId: Schema.String,
    senderDid: Schema.String,
  }),
});

const flushTraffic = Effect.fn("Traffic.flush")(function* flush(
  sql: Sql,
  env: Bindings
) {
  const entries = yield* storageOperation(() => pendingTraffic(sql));

  if (entries.length === 0) {
    return;
  }

  yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () =>
      Promise.resolve(
        env.MAILBOX.getByName(trafficDid).recordTraffic(JSON.stringify(entries))
      ),
  });
  yield* storageOperation(() => {
    for (const entry of entries) {
      sql.exec("DELETE FROM traffic_outbox WHERE seq=?", entry.recipientSeq);
    }
  });
});

const celldBlockLimit = Duration.seconds(30);

const transactionLimit = Duration.sum(celldBlockLimit, Duration.seconds(5));

export class Mailbox extends DurableObject<Bindings> {
  protected readonly store;
  protected readonly extraDeadline:
    | ((now: number, fire: boolean) => number)
    | undefined;
  protected readonly answersPing: boolean = true;
  private readonly sql;
  private readonly feedSockets;
  private readonly lookupScope: AsyncLocalStorage<LookupDispatchObservation>;

  constructor(ctx: DurableObjectState, bindings: Bindings) {
    const scope = new AsyncLocalStorage<LookupDispatchObservation>();

    const env = withLookupBindings(
      bindings,
      () => scope.getStore(),
      () => true
    );

    super(ctx, env);
    this.lookupScope = scope;
    const recipient = ctx.id.name;

    if (recipient?.startsWith("did:web:") !== true) {
      throw failure("Forbidden", 403);
    }

    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS wake_attempts (id INTEGER PRIMARY KEY, sender TEXT NOT NULL, tid TEXT NOT NULL, outcome TEXT NOT NULL)"
    );
    this.sql = {
      exec: (query: string, ...values: readonly (string | number)[]) =>
        ctx.storage.sql.exec(query, ...values),
      transaction: <A>(operation: () => A) =>
        ctx.storage.transactionSync(operation),
    };
    this.feedSockets = trafficSockets(
      ctx,
      (token) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            authenticateClaims({
              audience: `${env.SERVICE_DID}#mailbox`,
              authorization: `Bearer ${token}`,
              now,
              nsid: SubscribeTraffic.Method.nsid,
            })
          ),
          Effect.provide(Layer.merge(this.documents(), replayLayer(env))),
          Effect.tapError((error) =>
            logSocketClaimsFailure(SubscribeTraffic.Method.nsid, error)
          ),
          Effect.tap((claims) => ordinaryCaller(env, claims.iss)),
          Effect.tap((claims) =>
            storageOperation(() => {
              trafficPermission(
                claims.iss,
                didAllowlist(env.OPERATOR_DIDS),
                didAllowlist(env.OBSERVER_DIDS)
              );
            })
          )
        ),
      () => trafficWatermark(this.sql)
    );
    const takeTurn = oneAtATime(transactionLimit);
    this.store = sqliteStore(
      this.sql,
      recipient,
      (events, lease) => {
        this.committed(events, lease);

        if (
          env.ISSUER !== undefined &&
          recipient !== trafficDid &&
          pendingNameState(this.sql) !== undefined
        ) {
          ctx.waitUntil(Effect.runPromise(this.flushNameState()));
        }
      },
      env.DELEGATION === "true",
      {
        transaction: (operation, shouldArm) => {
          const deadlineFor = this.extraDeadline;

          return takeTurn(
            (commit) => ctx.storage.transaction(commit),
            (tx: DurableObjectTransaction) =>
              Effect.runPromise(
                Effect.gen(function* mailboxCommit() {
                  const result = operation();

                  const outbox = shouldArm();

                  if (outbox || deadlineFor) {
                    const alarm = yield* Effect.promise(() => tx.getAlarm());
                    const now = yield* Clock.currentTimeMillis;

                    const deadline = Math.min(
                      outbox ? now + 1000 : Number.POSITIVE_INFINITY,
                      deadlineFor?.(now, false) ?? Number.POSITIVE_INFINITY
                    );

                    if (
                      Number.isFinite(deadline) &&
                      (alarm === null || alarm > deadline)
                    ) {
                      yield* Effect.promise(() => tx.setAlarm(deadline));
                    }
                  }

                  return result;
                })
              )
          );
        },
      }
    );

    if (recipient !== trafficDid && this.hasPendingOutbox()) {
      void ctx.blockConcurrencyWhile(() =>
        Effect.runPromise(
          Effect.gen(function* recoverOutboxAlarm() {
            const alarm = yield* Effect.promise(() => ctx.storage.getAlarm());

            if (alarm === null) {
              const now = yield* Clock.currentTimeMillis;
              yield* Effect.promise(() => ctx.storage.setAlarm(now + 1000));
            }
          })
        )
      );
    }
  }

  private hasPendingOutbox() {
    return (
      [...this.sql.exec("SELECT 1 FROM traffic_outbox LIMIT 1")].length > 0 ||
      this.hasPendingDelegations() ||
      (this.env.ISSUER !== undefined &&
        [...this.sql.exec("SELECT 1 FROM name_outbox LIMIT 1")].length > 0)
    );
  }

  recordTraffic(json: string) {
    const entries = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Array(TrafficOutboxEntry).check(Schema.isMaxLength(100))
      )
    )(json);

    if (this.ctx.id.name !== trafficDid) {
      throw failure("Forbidden", 403);
    }

    appendTraffic(this.sql, entries);
    this.feedSockets.broadcast();
  }

  readTraffic(json: string, issuer: string) {
    return Effect.runPromise(
      storageOperation(() => {
        trafficPermission(
          issuer,
          didAllowlist(this.env.OPERATOR_DIDS),
          didAllowlist(this.env.OBSERVER_DIDS)
        );

        const params = Schema.decodeUnknownSync(
          Schema.fromJsonString(Traffic.Params)
        )(json);

        return {
          body: JSON.stringify(
            listTraffic(this.sql, params, this.env.DELEGATION === "true")
          ),
          status: 200,
        };
      }).pipe(
        Effect.catchTag("XrpcFailure", (error) =>
          Effect.succeed({
            body: JSON.stringify({ error: error.error }),
            status: error.status,
          })
        )
      )
    );
  }

  device(nsid: string, input: string, issuer: string) {
    return Effect.runPromise(
      runDevice(
        this.sql,
        this.ctx.id.name ?? "",
        didAllowlist(this.env.OPERATOR_DIDS),
        nsid,
        input,
        issuer
      ).pipe(
        Effect.match({
          onFailure: (error) => ({
            body: JSON.stringify({ error: error.error }),
            status: error.status,
          }),
          onSuccess: (body) => ({ body, status: 200 }),
        })
      )
    );
  }

  inbox(nsid: string, input: string, issuer: string) {
    return Effect.runPromise(
      runInbox(nsid, input, issuer, didAllowlist(this.env.OPERATOR_DIDS)).pipe(
        Effect.provide(this.store),
        Effect.match({
          onFailure: (error) => ({
            body: JSON.stringify({ error: error.error }),
            status: error.status,
          }),
          onSuccess: (body) => ({ body, status: 200 }),
        })
      )
    );
  }

  readLastTurnStart(json: string) {
    if (this.ctx.id.name !== trafficDid) {
      throw failure("Forbidden", 403);
    }

    const { did, name, session } = Schema.decodeSync(
      Schema.fromJsonString(TurnStartKey)
    )(json);

    return lastTurnStart(this.sql, did, name, session);
  }

  readNameHealth(json: string, issuer: string) {
    const { ctx, sql, env } = this;

    return Effect.runPromise(
      Effect.gen(function* readHealth() {
        const params = yield* Schema.decodeEffect(
          Schema.fromJsonString(NameHealth.Params)
        )(json);

        if (params.recipientDid !== ctx.id.name) {
          return yield* failure("Forbidden", 403);
        }

        const result = yield* nameHealth(
          sql,
          params,
          issuer,
          nameHealthReaders(env)
        );

        return {
          body: JSON.stringify(
            yield* Schema.encodeEffect(NameHealth.Output)(
              yield* withTurnStart(env, params, result)
            )
          ),
          status: 200,
        };
      }).pipe(
        Effect.match({
          onFailure: (error) => ({
            body: JSON.stringify({
              error: Schema.is(XrpcFailure)(error)
                ? error.error
                : "MailboxUnavailable",
            }),
            status: Schema.is(XrpcFailure)(error) ? error.status : 503,
          }),
          onSuccess: (result) => result,
        })
      )
    );
  }

  recordWake(sender: string, tid: string, outcome: "accepted" | "unavailable") {
    this.ctx.storage.sql.exec(
      "INSERT INTO wake_attempts (sender,tid,outcome) VALUES (?,?,?)",
      sender,
      tid,
      outcome
    );
  }

  wakeEvidence() {
    return [
      ...this.ctx.storage.sql.exec(
        "SELECT sender,tid,outcome FROM wake_attempts ORDER BY id"
      ),
    ];
  }

  publicAttentionStatus() {
    return Effect.runPromise(
      Effect.gen(function* publicAttentionStatus() {
        const store = yield* MailboxStore;

        return yield* store.readTransaction((tx) =>
          JSON.stringify(tx.attentionStatus() ?? defaultStatus())
        );
      }).pipe(Effect.provide(this.store))
    );
  }

  protected documents(): ReturnType<typeof documentsLayer> {
    return documentsLayer(this.env, false, {
      did: this.ctx.id.name,
      registeredDocument: () => this.registeredDocument(),
    });
  }

  private hasPendingDelegations() {
    return (
      this.env.DELEGATION === "true" &&
      [
        ...this.sql.exec(
          "SELECT 1 FROM messages WHERE json_extract(value,'$.delegationPending') IS NOT NULL LIMIT 1"
        ),
      ].length > 0
    );
  }

  private delegationTransport() {
    const { env } = this;

    return Layer.succeed(DelegationTransport, {
      append: (did, copy) =>
        Schema.encodeEffect(Schema.fromJsonString(DelegatedCopy))(copy).pipe(
          Effect.mapError(() => failure("InvalidRequest")),
          Effect.flatMap((json) =>
            Effect.tryPromise({
              catch: () => failure("MailboxUnavailable", 503),
              try: () => env.MAILBOX.getByName(did).appendDelegated(json),
            })
          )
        ),
    });
  }

  appendDelegated(json: string) {
    const { env, ctx } = this;

    return Effect.runPromise(
      Effect.gen(function* appendDelegated() {
        if (env.DELEGATION !== "true" || env.ISSUER === undefined) {
          return yield* failure("Forbidden", 403);
        }

        const copy = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(DelegatedCopy)
        )(json);

        const resolver = yield* DidResolver;

        const signed = yield* openPlaintext(copy.envelope, (did, key) =>
          resolver.resolve(did, key, "authentication").pipe(
            Effect.mapError(
              () =>
                new EnvelopeFailure({
                  reason: "Unauthorized sender signing key",
                })
            )
          )
        );

        const payload = yield* Schema.decodeUnknownEffect(PayloadJson)(
          new TextDecoder().decode(signed.body)
        );

        if (payload.to !== copy.delegatedFor) {
          return yield* failure("Forbidden", 403);
        }

        const issuers = env.ISSUER;

        const deskDid = yield* Effect.tryPromise({
          catch: () => failure("MailboxUnavailable", 503),
          try: () =>
            issuers.getByName(issuerInstance).lookupName(copy.delegatedFor),
        });

        if (deskDid !== copy.envelope.aad.recipientDid) {
          return yield* failure("Forbidden", 403);
        }

        const admission = yield* acceptDelegated(copy);

        if (Option.isSome(admission)) {
          yield* wakeHosted(
            env,
            copy.delegateDid,
            JSON.stringify({ receipt: admission.value }),
            ctx
          );
        }

        return yield* Effect.void;
      }).pipe(Effect.provide(Layer.merge(this.store, this.documents())))
    );
  }

  route(request: XrpcRequest, issuer: string) {
    const { env } = this;

    let replayed = false;

    const layer = mailboxHandlers(
      {
        delegation: env.DELEGATION === "true",
        didTemplate: env.ISSUER_DID_TEMPLATE,
        operators: didAllowlist(this.env.OPERATOR_DIDS),
        resolvers: didAllowlist(this.env.LEASE_RESOLVERS),
        staticDocuments: Schema.decodeSync(
          Schema.fromJsonString(Schema.Array(Defs.DidDocument))
        )(documentsJson(this.env)),
      },
      () => {
        replayed = true;
      }
    ).pipe(
      Layer.provide(
        Layer.succeed(SenderFence, {
          check: Effect.fn("SenderFence.check")(function* check(
            did: string,
            fence: { readonly leaseId?: string; readonly generation?: number }
          ) {
            const response = yield* Effect.tryPromise({
              catch: () => failure("MailboxUnavailable", 503),
              try: () => env.MAILBOX.getByName(did).checkSend(fence),
            });

            if (!response) {
              return yield* Effect.fail(failure("LeaseMismatch", 409));
            }

            return yield* Effect.void;
          }),
        })
      ),
      Layer.provide(
        Layer.succeed(AttentionDirectory, {
          resolve: Effect.fn("AttentionDirectory.resolve")(function* resolve(
            name: string
          ) {
            const issuers = env.ISSUER;

            if (issuers === undefined) {
              return yield* Effect.fail(failure("MailboxUnavailable", 503));
            }

            const did = yield* Effect.tryPromise({
              catch: () => failure("MailboxUnavailable", 503),
              try: () => issuers.getByName(issuerInstance).lookupName(name),
            });

            return Option.fromUndefinedOr(did);
          }),
          status: Effect.fn("AttentionDirectory.status")(function* status(
            did: string
          ) {
            const value = yield* Effect.tryPromise({
              catch: () => failure("MailboxUnavailable", 503),
              try: () => env.MAILBOX.getByName(did).publicAttentionStatus(),
            });

            return yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(AttentionStatus.Main)
            )(value).pipe(
              Effect.mapError(() => failure("MailboxUnavailable", 503))
            );
          }),
        })
      ),
      Layer.provide(this.delegationTransport()),
      Layer.provide(this.store),
      Layer.provide(Layer.succeed(Caller, { did: issuer })),
      Layer.provide(this.documents())
    );

    return Effect.runPromise(
      Effect.gen(function* step1() {
        const server = yield* MailboxServer;
        const route = server.routes.get(`/xrpc/${request.nsid}`);

        if (!route) {
          return {
            body: { error: "InvalidRequest" },
            kind: "json",
            status: 404,
          };
        }

        return yield* route.handle(request).pipe(
          Effect.catchTag("SchemaError", () =>
            Effect.succeed({
              body: { error: "InvalidRequest" },
              kind: "json",
              status: 400,
            })
          )
        );
      }).pipe(
        Effect.map((response) => ({
          body: JSON.stringify(response.body) ?? "",
          replayed,
          status: response.status,
        })),
        Effect.provide(serverLayer.pipe(Layer.provide(layer))),
        Effect.flatMap((response) =>
          response.status < 400
            ? Effect.succeed(response)
            : this.failurePosition(request).pipe(
                Effect.map((position) => ({ ...response, ...position }))
              )
        )
      )
    );
  }

  private failurePosition(
    request: XrpcRequest
  ): Effect.Effect<{ readonly seq?: number }> {
    if (request.nsid === List.Method.nsid) {
      return Schema.decodeUnknownEffect(ListPosition)(request.params).pipe(
        Effect.map(({ afterSeq }) => ({ seq: afterSeq })),
        Effect.orElseSucceed(unknownPosition)
      );
    }

    if (
      request.nsid !== Deliver.Method.nsid &&
      request.nsid !== Ack.Method.nsid
    ) {
      return Effect.succeed({});
    }

    return Schema.decodeUnknownEffect(MessagePosition)(request.input).pipe(
      Effect.flatMap(({ message }) =>
        MailboxStore.use((store) =>
          store.readTransaction((tx) => {
            const stored = tx.get(message.senderDid, message.messageId);

            return stored === undefined ? {} : { seq: stored.admission.seq };
          })
        )
      ),
      Effect.provide(this.store),
      Effect.orElseSucceed(unknownPosition)
    );
  }
  acquireLease(json: string) {
    const input = Schema.decodeSync(Schema.fromJsonString(Acquire.Input))(json);

    return Effect.runPromise(
      LeaseAuthority.use((leases) => leases.acquire(input)).pipe(
        Effect.map((lease) => JSON.stringify(lease)),
        Effect.provide(leaseLayer.pipe(Layer.provide(this.store)))
      )
    );
  }
  renewLease(json: string) {
    const input = Schema.decodeSync(Schema.fromJsonString(Renew.Input))(json);

    return Effect.runPromise(
      LeaseAuthority.use((leases) => leases.renew(input)).pipe(
        Effect.map((lease) => JSON.stringify(lease)),
        Effect.provide(leaseLayer.pipe(Layer.provide(this.store)))
      )
    );
  }
  releaseLease(json: string) {
    const input = Schema.decodeSync(Schema.fromJsonString(Release.Input))(json);

    return Effect.runPromise(
      LeaseAuthority.use((leases) => leases.release(input)).pipe(
        Effect.provide(leaseLayer.pipe(Layer.provide(this.store)))
      )
    );
  }
  checkSend(fence: {
    readonly leaseId?: string;
    readonly generation?: number;
  }) {
    return Effect.runPromise(
      LeaseAuthority.use((leases) => leases.checkSend(fence)).pipe(
        Effect.as(true),
        Effect.catchTag("XrpcFailure", (error) =>
          error.error === "LeaseMismatch"
            ? Effect.succeed(false)
            : Effect.fail(error)
        ),
        Effect.provide(leaseLayer.pipe(Layer.provide(this.store)))
      )
    );
  }
  storeDocument(json: string) {
    const document = Schema.decodeSync(Schema.fromJsonString(Defs.DidDocument))(
      json
    );

    const staticDocuments = Schema.decodeSync(
      Schema.fromJsonString(Schema.Array(Defs.DidDocument))
    )(documentsJson(this.env));

    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.transaction((tx) => {
          storeDocument(tx, staticDocuments, document);

          return "stored";
        })
      ).pipe(
        Effect.catchTag("XrpcFailure", (error) => Effect.succeed(error.error)),
        Effect.provide(this.store)
      )
    );
  }
  presence() {
    return Effect.runPromise(
      Effect.gen(function* presence() {
        const store = yield* MailboxStore;
        const now = yield* Clock.currentTimeMillis;

        return yield* store.readTransaction((tx) =>
          presenceOf(tx.lease(), now)
        );
      }).pipe(Effect.provide(this.store))
    );
  }
  private flushNameState() {
    const { env, sql } = this;
    const issuers = env.ISSUER;

    return Effect.gen(function* flushNameState() {
      const pending = yield* storageOperation(() => pendingNameState(sql));

      if (pending === undefined || issuers === undefined) {
        return;
      }

      const json = yield* Schema.encodeEffect(Schema.fromJsonString(NameState))(
        pending
      ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)));

      const ack = yield* Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () => issuers.getByName(issuerInstance).observeStanding(json),
      });

      if (ack === pending.version) {
        yield* storageOperation(() => {
          ackNameState(sql, ack);
        });
      }
    }).pipe(
      Effect.tapError(() => Effect.logWarning("Standing outbox retry pending")),
      Effect.ignore
    );
  }

  standingRevision() {
    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.readTransaction((tx) =>
          Schema.encodeSync(Schema.fromJsonString(NameState))(
            standingState(this.sql, tx)
          )
        )
      ).pipe(Effect.provide(this.store))
    );
  }

  applyStandingTicket(json: string) {
    const ticket = Schema.decodeSync(Schema.fromJsonString(Ticket))(json);
    const { sql, env } = this;

    return Effect.runPromise(
      Effect.gen(function* applyStandingTicket() {
        const store = yield* MailboxStore;
        const now = yield* Clock.currentTimeMillis;

        const reply = yield* store.standingTransaction(now, (tx, stage) =>
          applyNameTicket(sql, tx, ticket, configuredDocuments(env), now, stage)
        );

        return yield* Schema.encodeEffect(Schema.fromJsonString(TicketReply))(
          reply
        );
      }).pipe(Effect.provide(this.store))
    );
  }

  retire(json: string, holderMayRetire: boolean) {
    const retirement = Schema.decodeSync(Schema.fromJsonString(Retirement))(
      json
    );

    const staticDocuments = Schema.decodeSync(
      Schema.fromJsonString(Schema.Array(Defs.DidDocument))
    )(documentsJson(this.env));

    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.standingTransaction(
          Effect.runSync(Clock.currentTimeMillis),
          (tx) => {
            markRetired(tx, staticDocuments, retirement, holderMayRetire);

            return "retired";
          }
        )
      ).pipe(
        Effect.catchTag("XrpcFailure", (error) =>
          Effect.succeed(
            error.error === "LeaseLive"
              ? JSON.stringify({ error: error.error, message: error.message })
              : error.error
          )
        ),
        Effect.provide(this.store)
      )
    );
  }
  repoint(successor: string, updatedAt: number) {
    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.standingTransaction(
          Effect.runSync(Clock.currentTimeMillis),
          (tx) =>
            Schema.encodeSync(Schema.fromJsonString(Retirement))(
              repointRetirement(tx, successor, updatedAt)
            )
        )
      ).pipe(
        Effect.catchTag("XrpcFailure", (error) =>
          Effect.succeed(JSON.stringify({ error: error.error }))
        ),
        Effect.provide(this.store)
      )
    );
  }
  unretire() {
    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.standingTransaction(
          Effect.runSync(Clock.currentTimeMillis),
          (tx) => {
            const cleared = tx.retirement() !== undefined;
            tx.setRetirement(undefined);

            return cleared;
          }
        )
      ).pipe(Effect.provide(this.store))
    );
  }
  retirement() {
    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.readTransaction((tx) => {
          const current = tx.retirement();

          return current === undefined
            ? undefined
            : Schema.encodeSync(Schema.fromJsonString(Retirement))(current);
        })
      ).pipe(Effect.provide(this.store))
    );
  }
  standing() {
    const staticDocuments = Schema.decodeSync(
      Schema.fromJsonString(Schema.Array(Defs.DidDocument))
    )(documentsJson(this.env));

    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.readTransaction((tx) => {
          const { exists, retirement } = standingOf(tx, staticDocuments);

          return {
            exists,
            leaseExpiresAt: tx.lease()?.expiresAt ?? 0,
            retirement:
              retirement === undefined
                ? undefined
                : Schema.encodeSync(Schema.fromJsonString(Retirement))(
                    retirement
                  ),
            version: standingState(this.sql, tx).version,
          };
        })
      ).pipe(Effect.provide(this.store))
    );
  }
  leftUnread() {
    return Effect.runPromise(
      MailboxStore.use((store) =>
        store.readTransaction((tx) =>
          leftUnread(tx, Effect.runSync(Clock.currentTimeMillis))
        )
      ).pipe(Effect.provide(this.store))
    );
  }
  private readRegisteredDocument() {
    return MailboxStore.use((store) =>
      store.readTransaction((tx) => {
        const document = tx.document();

        return document === undefined ? undefined : JSON.stringify(document);
      })
    ).pipe(Effect.provide(this.store));
  }

  registeredDocument() {
    return Effect.runPromise(this.readRegisteredDocument());
  }

  observedRegisteredDocument(candidate: string) {
    const trace = newLookupTrace();

    return this.lookupScope.run({ candidate, trace }, () =>
      Effect.runPromise(
        this.readRegisteredDocument().pipe(
          Effect.map((document) => ({ document, reach: lookupReach(trace) }))
        )
      )
    );
  }
  settle(
    sender: string,
    tid: string,
    command: "expire" | "fail",
    detail?: string
  ) {
    return Effect.runPromise(
      Effect.gen(function* settleDelivery() {
        const terminal = yield* TerminalDelivery;

        return JSON.stringify(
          yield* terminal.settle(sender, tid, command, detail)
        );
      }).pipe(Effect.provide(terminalLayer.pipe(Layer.provide(this.store))))
    );
  }

  inject(sender: string, tid: string, leaseId: string, generation: number) {
    return Effect.runPromise(
      Effect.gen(function* inject() {
        const store = yield* MailboxStore;
        const now = yield* Clock.currentTimeMillis;

        return JSON.stringify(
          yield* store.transaction((tx) => {
            validLease(tx, { generation, leaseId }, now);

            return deliverMessage(tx, sender, tid, now);
          })
        );
      }).pipe(Effect.provide(this.store))
    );
  }

  private committed(events: readonly Event[], lease: LeaseValue | undefined) {
    if (events.length > 0 && this.hasPendingDelegations()) {
      this.ctx.waitUntil(
        Effect.runPromise(
          flushDelegations.pipe(
            Effect.provide(Layer.merge(this.store, this.delegationTransport())),
            Effect.tapError(() =>
              Effect.logWarning(
                "Delegate copy pending; durable outbox will retry"
              )
            ),
            Effect.ignore
          )
        )
      );
    }

    if (events.length > 0) {
      this.ctx.waitUntil(
        Effect.runPromise(
          flushTraffic(this.sql, this.env).pipe(
            Effect.tapError(() =>
              Effect.logWarning(
                "Traffic journal unavailable; durable outbox will retry"
              )
            ),
            Effect.ignore
          )
        )
      );
    }

    for (const socket of this.ctx.getWebSockets()) {
      const attachment = Schema.decodeUnknownSync(SocketAttachment)(
        socket.deserializeAttachment()
      );

      if (attachment.state === "closed") {
        continue;
      }

      if (
        !lease ||
        lease.expiresAt <= Effect.runSync(Clock.currentTimeMillis) ||
        lease.leaseId !== attachment.leaseId ||
        lease.generation !== attachment.generation
      ) {
        Mailbox.closeSocket(socket, socketCodes.stale, "Stale lease");
        continue;
      }

      if (attachment.state === "authenticated") {
        for (const event of events) {
          sendIfOpen(
            socket,
            JSON.stringify({
              $type: "sh.mschf.ratking.mailbox.subscribe#notice",
              seq: event.seq,
            })
          );
        }
      }
    }
  }

  private static refuseSignIn(
    socket: WebSocket,
    refusal: ReturnType<typeof signInRefusal>
  ) {
    const { state } = Schema.decodeUnknownSync(SocketAttachment)(
      socket.deserializeAttachment()
    );

    return refuseSignIn(state, refusal, ({ code, reason }) => {
      Mailbox.closeSocket(socket, code, reason);
    });
  }

  private static expireSignIn(
    socket: WebSocket,
    { state }: SocketAttachmentValue
  ) {
    if (state === "authenticating") {
      Effect.runSync(
        Mailbox.refuseSignIn(
          socket,
          uncheckedSignIn(Subscribe.Method.nsid, SLOW_CHECK)
        )
      );

      return;
    }

    Mailbox.closeSocket(socket, socketCodes.timeout, "Authentication timeout");
  }

  private static closeSocket(socket: WebSocket, code: number, reason: string) {
    const attachment = Schema.decodeUnknownSync(SocketAttachment)(
      socket.deserializeAttachment()
    );

    socket.serializeAttachment(socketStep(attachment, "close"));
    socket.close(code, reason);
  }

  override fetch(request: Request) {
    if (this.ctx.id.name === trafficDid) {
      return this.feedSockets.fetch(request);
    }

    return Effect.runPromise(
      Effect.gen(
        function* upgrade(this: Mailbox) {
          const url = new URL(request.url);

          if (
            request.method !== "GET" ||
            request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
            [...url.searchParams.keys()].some(
              (key) => !["recipientDid", "leaseId", "generation"].includes(key)
            )
          ) {
            return yield* Effect.fail(failure("InvalidRequest"));
          }

          const params = yield* Subscribe.decodeParams([
            ...url.searchParams.entries(),
          ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

          const store = yield* MailboxStore;
          const now = yield* Clock.currentTimeMillis;
          yield* store.readTransaction((tx) => {
            if (params.recipientDid !== tx.recipient()) {
              throw failure("Forbidden", 403);
            }

            validLease(tx, params, now);
          });
          const pair = new WebSocketPair();
          const [server, client] = Object.values(pair);

          if (!server || !client) {
            return yield* Effect.fail(failure("MailboxUnavailable", 503));
          }

          this.ctx.acceptWebSocket(server);
          server.serializeAttachment({
            ...params,
            deadline: now + 5000,
            state: "awaitingAuth",
          });

          const alarm = yield* Effect.promise(() =>
            this.ctx.storage.getAlarm()
          );

          if (alarm === null || alarm > now + 5000) {
            yield* Effect.promise(() => this.ctx.storage.setAlarm(now + 5000));
          }

          return new Response(null, { status: 101, webSocket: client });
        }.bind(this)
      ).pipe(
        Effect.provide(this.store),
        Effect.catchTag("XrpcFailure", (error) =>
          Effect.succeed(errorResponse(error))
        )
      )
    );
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    return Mailbox.logged("webSocketMessage", () =>
      this.runWebSocketMessage(socket, message)
    );
  }

  private runWebSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer
  ) {
    if (this.ctx.id.name === trafficDid) {
      return this.feedSockets.message(socket, message);
    }

    const attachment = Schema.decodeUnknownSync(SocketAttachment)(
      socket.deserializeAttachment()
    );

    if (
      this.answersPing &&
      attachment.state === "authenticated" &&
      message === pingFrame
    ) {
      return this.answerPing(socket);
    }

    if (attachment.state !== "awaitingAuth") {
      Mailbox.closeSocket(socket, socketCodes.auth, "Unexpected frame");

      return Promise.resolve();
    }

    if (Effect.runSync(Clock.currentTimeMillis) >= attachment.deadline) {
      Mailbox.closeSocket(
        socket,
        socketCodes.timeout,
        "Authentication timeout"
      );

      return Promise.resolve();
    }

    socket.serializeAttachment(socketStep(attachment, "authenticate"));

    return Effect.runPromise(
      Effect.gen(
        function* socketAuth(this: Mailbox) {
          const auth = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({
                $type: Schema.Literal(
                  "sh.mschf.ratking.mailbox.subscribe#auth"
                ),
                token: Subscribe.Auth.schema.fields.token,
              })
            )
          )(message).pipe(Effect.mapError(() => failure("AuthRequired", 401)));

          const issuer = yield* authenticate({
            audience: `${this.env.SERVICE_DID}#mailbox`,
            authorization: `Bearer ${auth.token}`,
            now: yield* Clock.currentTimeMillis,
            nsid: Subscribe.Method.nsid,
          }).pipe(
            Effect.provide(
              Layer.merge(this.documents(), replayLayer(this.env))
            ),
            Effect.tapError((error) =>
              logSocketClaimsFailure(Subscribe.Method.nsid, error)
            ),
            Effect.tap((caller) => ordinaryCaller(this.env, caller)),
            beforeDeadline(attachment.deadline)
          );

          if (issuer !== attachment.recipientDid || issuer === trafficDid) {
            return yield* Effect.fail(failure("Forbidden", 403));
          }

          const store = yield* MailboxStore;
          const now = yield* Clock.currentTimeMillis;
          yield* store.readTransaction((tx) => {
            validLease(tx, attachment, now);

            const current = Schema.decodeUnknownSync(SocketAttachment)(
              socket.deserializeAttachment()
            );

            if (current.state !== "authenticating") {
              return;
            }

            if (now >= current.deadline) {
              throw unavailable(SLOW_CHECK);
            }

            socket.serializeAttachment(socketStep(current, "accept"));
            sendIfOpen(
              socket,
              JSON.stringify({
                $type: "sh.mschf.ratking.mailbox.subscribe#notice",
                answersPing: this.answersPing || undefined,
                seq: tx.watermark(),
              })
            );
          });

          return yield* Effect.void;
        }.bind(this)
      ).pipe(
        Effect.provide(this.store),
        Effect.catchCause((cause) =>
          Mailbox.refuseSignIn(
            socket,
            signInRefusal(Subscribe.Method.nsid, cause)
          )
        )
      )
    );
  }

  private answerPing(socket: WebSocket) {
    return Effect.runPromise(
      Effect.gen(function* answer() {
        const store = yield* MailboxStore;
        const now = yield* Clock.currentTimeMillis;

        yield* store.readTransaction((tx) => {
          const current = Schema.decodeUnknownSync(SocketAttachment)(
            socket.deserializeAttachment()
          );

          validLease(tx, current, now);

          if (now < (current.answeredPingAt ?? 0) + PING_INTERVAL_MS) {
            return;
          }

          socket.serializeAttachment({ ...current, answeredPingAt: now });
          sendIfOpen(
            socket,
            JSON.stringify({
              $type: "sh.mschf.ratking.mailbox.subscribe#pong",
              seq: tx.watermark(),
            })
          );
        });
      }).pipe(
        Effect.provide(this.store),
        Effect.catchTag("XrpcFailure", (error) =>
          error.error === "LeaseMismatch"
            ? Effect.sync(() => {
                Mailbox.closeSocket(socket, socketCodes.stale, "Stale lease");
              })
            : Effect.logWarning(
                "A ping got no answer; the reader reconnects when a second one goes unanswered"
              )
        )
      )
    );
  }

  override webSocketClose(socket: WebSocket) {
    return Mailbox.logged("webSocketClose", () =>
      this.runWebSocketClose(socket)
    );
  }

  private runWebSocketClose(socket: WebSocket) {
    if (this.ctx.id.name === trafficDid) {
      this.feedSockets.close(socket);

      return this.feedSockets.alarm();
    }

    const attachment = Schema.decodeUnknownSync(SocketAttachment)(
      socket.deserializeAttachment()
    );

    socket.serializeAttachment(socketStep(attachment, "close"));

    return this.wakeBy(this.nextDeadline());
  }

  override webSocketError(socket: WebSocket) {
    return Mailbox.logged("webSocketError", () =>
      this.runWebSocketError(socket)
    );
  }

  private runWebSocketError(socket: WebSocket) {
    if (this.ctx.id.name === trafficDid) {
      this.feedSockets.close(socket);

      return this.feedSockets.alarm();
    }

    Mailbox.closeSocket(socket, socketCodes.auth, "Socket error");

    return this.wakeBy(this.nextDeadline());
  }

  override alarm() {
    return Mailbox.logged("alarm", () => this.runAlarm());
  }

  private static logged(handler: string, run: () => Promise<void> | void) {
    return Effect.runPromise(
      Effect.promise(() => Promise.resolve(run())).pipe(
        Effect.tapCause((cause) =>
          Effect.logError(`Mailbox ${handler} failed`, Cause.pretty(cause))
        )
      )
    );
  }

  private runAlarm() {
    if (this.ctx.id.name === trafficDid) {
      return this.feedSockets.alarm();
    }

    this.extraDeadline?.(Effect.runSync(Clock.currentTimeMillis), true);

    return Effect.runPromise(
      this.flushNameState().pipe(
        Effect.andThen(flushTraffic(this.sql, this.env)),
        Effect.andThen(
          this.hasPendingDelegations()
            ? flushDelegations.pipe(
                Effect.provide(
                  Layer.merge(this.store, this.delegationTransport())
                )
              )
            : Effect.void
        ),
        Effect.tapError(() => Effect.logWarning("Traffic retry pending")),
        Effect.ignore,
        Effect.flatMap(() => Effect.promise(() => this.rearm()))
      )
    );
  }

  private rearm() {
    const deadline = this.nextDeadline();

    return Number.isFinite(deadline)
      ? this.ctx.storage.setAlarm(deadline)
      : Promise.resolve();
  }

  private nextDeadline() {
    let deadline =
      this.extraDeadline?.(Effect.runSync(Clock.currentTimeMillis), true) ??
      Number.POSITIVE_INFINITY;

    for (const socket of this.ctx.getWebSockets()) {
      const attachment = Schema.decodeUnknownSync(SocketAttachment)(
        socket.deserializeAttachment()
      );

      if (
        attachment.state === "awaitingAuth" ||
        attachment.state === "authenticating"
      ) {
        if (Effect.runSync(Clock.currentTimeMillis) >= attachment.deadline) {
          Mailbox.expireSignIn(socket, attachment);
        } else {
          deadline = Math.min(deadline, attachment.deadline);
        }
      }
    }

    if (this.hasPendingOutbox()) {
      deadline = Math.min(
        deadline,
        Effect.runSync(Clock.currentTimeMillis) + 1000
      );
    }

    return deadline;
  }

  private wakeBy(deadline: number) {
    const { storage } = this.ctx;

    return Effect.runPromise(
      Effect.gen(function* wakeBy() {
        const alarm = yield* Effect.promise(() => storage.getAlarm());

        if (Number.isFinite(deadline) && (alarm === null || alarm > deadline)) {
          yield* Effect.promise(() => storage.setAlarm(deadline));
        }
      })
    );
  }
}

const methods = new Set<string>(
  [
    Send.Method,
    Ack.Method,
    Deliver.Method,
    Acquire.Method,
    Renew.Method,
    Release.Method,
    PutDocument.Method,
    List.Method,
    Traffic.Method,
    NameHealth.Method,
    Resolve.Method,
    Peer.Method,
    Presence.Method,
    Subscribe.Method,
    SubscribeTraffic.Method,
    ...attentionMethods,
    ...issuerMethods,
    ...deskMethods,
    ...deviceMethods,
    ...inboxMethods,
  ].map<string>((method) => method.nsid)
)
  .add(seedNameStateNsid)
  .add(SeedFromMailbox.Method.nsid);

const issuerQuery = (
  nsid: string,
  entries: readonly (readonly [string, string])[]
): Effect.Effect<XrpcRequest["params"], Schema.SchemaError> => {
  switch (nsid) {
    case ListNames.Method.nsid: {
      return ListNames.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(ListNames.Params))
      );
    }

    case GetStanding.Method.nsid: {
      return GetStanding.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(GetStanding.Params))
      );
    }

    case ListRetired.Method.nsid: {
      return ListRetired.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(ListRetired.Params))
      );
    }

    case ListRoles.Method.nsid: {
      return ListRoles.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(ListRoles.Params))
      );
    }

    case DocumentBackfills.Method.nsid: {
      return DocumentBackfills.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(DocumentBackfills.Params))
      );
    }

    default: {
      return ResolveRecipient.decodeParams(entries).pipe(
        Effect.flatMap(Schema.encodeEffect(ResolveRecipient.Params))
      );
    }
  }
};

const admitRecipient = Effect.fn("Worker.admitRecipient")(
  function* admitRecipient(env: Bindings, nsid: string, recipient: string) {
    if (recipient === trafficDid) {
      return yield* failure("Forbidden", 403);
    }

    return yield* nsid === Send.Method.nsid
      ? checkRecipientRegistration(env, recipient)
      : Effect.void;
  }
);

const confirmSend = (
  env: Bindings,
  sender: string,
  resolvedFrom: string | undefined,
  recipient: string
) => {
  const issuers = env.ISSUER;

  if (resolvedFrom === undefined) {
    return Effect.void;
  }

  return confirmResolution(
    issuers === undefined
      ? undefined
      : (resolve) =>
          Effect.tryPromise({
            catch: () => failure("MailboxUnavailable", 503),
            try: () => issuers.getByName(issuerInstance).route(resolve, sender),
          }),
    resolvedFrom,
    recipient
  );
};

const issuerRequest = Effect.fn("Issuer.request")(function* issuerRequest(
  request: Request,
  env: Bindings,
  nsid: string,
  caller: string
) {
  const issuers = env.ISSUER;

  if (issuers === undefined) {
    return yield* Effect.fail(failure("MailboxUnavailable", 503));
  }

  let transport: XrpcRequest;

  if (
    nsid === GetStanding.Method.nsid ||
    nsid === ListNames.Method.nsid ||
    nsid === ListRetired.Method.nsid ||
    nsid === ListRoles.Method.nsid ||
    nsid === ResolveRecipient.Method.nsid ||
    nsid === DocumentBackfills.Method.nsid
  ) {
    if (request.method !== "GET") {
      return yield* Effect.fail(failure("InvalidRequest"));
    }

    const entries = [...new URL(request.url).searchParams.entries()];

    const params = yield* issuerQuery(nsid, entries).pipe(
      Effect.mapError(() => failure("InvalidRequest"))
    );

    transport = { input: undefined, method: "GET", nsid, params };
  } else {
    if (
      request.method !== "POST" ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json"
    ) {
      return yield* Effect.fail(failure("InvalidRequest"));
    }

    const input = yield* jsonBody(request);

    transport = {
      input: yield* Schema.decodeUnknownEffect(Schema.toEncoded(Runtime.Data))(
        input
      ).pipe(Effect.mapError(() => failure("InvalidRequest"))),
      method: "POST",
      nsid,
      params: undefined,
    };
  }

  const response = yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () =>
      issuers
        .getByName(issuerInstance)
        .route(transport, caller, env.NAME_STATE_VIEWS),
  });

  return jsonResponse(response.body, response.status);
});

const deskQuery = (
  nsid: string,
  entries: readonly (readonly [string, string])[]
) => {
  switch (nsid) {
    case DeskInbox.Method.nsid: {
      return DeskInbox.decodeParams(entries).pipe(
        Effect.flatMap((params) =>
          Schema.encodeEffect(DeskInbox.Params)(params).pipe(
            Effect.map((encoded) => ({ desk: params.desk, params: encoded }))
          )
        )
      );
    }

    case DeskPending.Method.nsid: {
      return DeskPending.decodeParams(entries).pipe(
        Effect.flatMap((params) =>
          Schema.encodeEffect(DeskPending.Params)(params).pipe(
            Effect.map((encoded) => ({ desk: params.desk, params: encoded }))
          )
        )
      );
    }

    default: {
      return DeskReplyFor.decodeParams(entries).pipe(
        Effect.flatMap((params) =>
          Schema.encodeEffect(DeskReplyFor.Params)(params).pipe(
            Effect.map((encoded) => ({ desk: params.desk, params: encoded }))
          )
        )
      );
    }
  }
};

const deskRequest = Effect.fn("Desk.request")(function* deskRequest(
  request: Request,
  env: Bindings,
  nsid: string,
  caller: string,
  scope: FailureScope
) {
  const desks = env.DESK;

  if (desks === undefined) {
    return yield* Effect.fail(failure("MailboxUnavailable", 503));
  }

  const query = deskMethods.some(
    (method) => method.nsid === nsid && method.method === "GET"
  );

  let desk: string;
  let transport: XrpcRequest;

  if (query) {
    if (request.method !== "GET") {
      return yield* Effect.fail(failure("InvalidRequest"));
    }

    const decoded = yield* deskQuery(nsid, [
      ...new URL(request.url).searchParams.entries(),
    ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

    ({ desk } = decoded);
    transport = {
      input: undefined,
      method: "GET",
      nsid,
      params: decoded.params,
    };
  } else {
    if (
      request.method !== "POST" ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json"
    ) {
      return yield* Effect.fail(failure("InvalidRequest"));
    }

    const input = yield* jsonBody(request);

    ({ desk } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ desk: Schema.String })
    )(input).pipe(Effect.mapError(() => failure("InvalidRequest"))));
    transport = {
      input: yield* Schema.decodeUnknownEffect(Schema.toEncoded(Runtime.Data))(
        input
      ).pipe(Effect.mapError(() => failure("InvalidRequest"))),
      method: "POST",
      nsid,
      params: undefined,
    };
  }

  if (desk === trafficDid || !desk.startsWith("did:web:")) {
    return yield* Effect.fail(failure("Forbidden", 403));
  }

  scope.recipient = desk;

  const response = yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () => desks.getByName(desk).route(transport, caller),
  });

  return jsonResponse(response.body, response.status);
});

const presenceRequest = Effect.fn("Mailbox.presence")(function* presenceRequest(
  request: Request,
  env: Bindings,
  scope: FailureScope
) {
  if (request.method !== "GET") {
    return yield* Effect.fail(failure("InvalidRequest"));
  }

  const params = yield* Presence.decodeParams([
    ...new URL(request.url).searchParams.entries(),
  ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

  if (params.did === trafficDid) {
    return yield* Effect.fail(failure("Forbidden", 403));
  }

  scope.recipient = params.did;

  const presence = yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () => env.MAILBOX.getByName(params.did).presence(),
  });

  const encoded = { did: params.did, held: presence.held };

  if (presence.renders !== undefined) {
    Object.assign(encoded, { renders: presence.renders });
  }

  if (presence.lastHeldAt !== undefined) {
    Object.assign(encoded, { lastHeldAt: isoTime(presence.lastHeldAt) });
  }

  const output = yield* Schema.decodeUnknownEffect(Presence.Output)(
    encoded
  ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)));

  return Response.json(yield* Schema.encodeEffect(Presence.Output)(output));
});

const serviceRequest = (
  request: Request,
  env: Bindings,
  nsid: string,
  issuer: string,
  scope: FailureScope
) => {
  if (nsid === NameHealth.Method.nsid) {
    return nameHealthRequest(request, env, issuer);
  }

  if (deviceMethods.some((method) => method.nsid === nsid)) {
    return deviceRequest(request, env, nsid, issuer);
  }

  if (inboxMethods.some((method) => method.nsid === nsid)) {
    return inboxRequest(request, env, nsid, issuer);
  }

  if (attentionMethods.some((method) => method.nsid === nsid)) {
    return attentionRequest(request, env, nsid, issuer, scope);
  }

  if (issuerMethods.some((method) => method.nsid === nsid)) {
    return issuerRequest(request, env, nsid, issuer);
  }

  if (deskMethods.some((method) => method.nsid === nsid)) {
    return deskRequest(request, env, nsid, issuer, scope);
  }

  if (nsid === Presence.Method.nsid) {
    return presenceRequest(request, env, scope);
  }

  return trafficRequest({
    issuer,
    nsid,
    observers: didAllowlist(env.OBSERVER_DIDS),
    operators: didAllowlist(env.OPERATOR_DIDS),
    read: (params, caller) =>
      Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () =>
          env.MAILBOX.getByName(trafficDid).readTraffic(
            JSON.stringify(params),
            caller
          ),
      }),
    request,
  });
};

const requestDocuments = (env: Bindings, nsid: string) =>
  isDirectoryMethod(nsid)
    ? directoryDocuments(env)
    : Effect.succeed(
        documentsLayer(
          env,
          nsid === seedNameStateNsid ||
            nsid === DirectoryDocuments.Method.nsid ||
            nsid === DocumentBackfills.Method.nsid ||
            nsid === SeedFromMailbox.Method.nsid
        )
      );

const seedStanding = Effect.fn("Issuer.seedStanding")(function* seedStanding(
  request: Request,
  env: Bindings,
  issuer: string
) {
  if (
    request.method !== "POST" ||
    !didAllowlist(env.OPERATOR_DIDS).includes(issuer)
  ) {
    return yield* failure("Forbidden", 403);
  }

  const issuers = env.ISSUER;

  if (issuers === undefined) {
    return yield* failure("MailboxUnavailable", 503);
  }

  const body = yield* Effect.tryPromise({
    catch: () => failure("InvalidRequest"),
    try: () => request.text(),
  });

  if (body.length > 512_000) {
    return yield* failure("InvalidRequest");
  }

  const { status } = yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () => issuers.getByName(issuerInstance).seedNameState(body, issuer),
  });

  return Response.json(
    status === 200 ? { ok: true } : { error: "SeedRefused" },
    { status }
  );
});

const seedFromMailboxRequest = Effect.fn("Issuer.seedFromMailbox")(
  function* seedFromMailboxRequest(
    request: Request,
    env: Bindings,
    issuer: string
  ) {
    if (
      request.method !== "POST" ||
      !didAllowlist(env.OPERATOR_DIDS).includes(issuer)
    ) {
      return yield* failure("Forbidden", 403);
    }

    const issuers = env.ISSUER;

    if (issuers === undefined) {
      return yield* failure("MailboxUnavailable", 503);
    }

    const input = yield* jsonBody(request).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SeedFromMailbox.Input)),
      Effect.mapError(() => failure("InvalidRequest"))
    );

    const results = yield* seedFromMailbox(
      { dids: input.dids, dryRun: input.dryRun === true },
      {
        backfill: (json, write, did) =>
          Effect.tryPromise({
            catch: () => failure("MailboxUnavailable", 503),
            try: () =>
              issuers
                .getByName(issuerInstance)
                .backfillDirectoryDocument(json, write, did),
          }),
        registered: (did) =>
          Effect.tryPromise({
            catch: () => failure("MailboxUnavailable", 503),
            try: () => env.MAILBOX.getByName(did).registeredDocument(),
          }),
      }
    );

    return Response.json(
      yield* Schema.encodeEffect(SeedFromMailbox.Output)(
        yield* Schema.decodeUnknownEffect(SeedFromMailbox.Output)({ results })
      ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)))
    );
  }
);

const cacheDirectoryDocument = Effect.fn("Issuer.cacheDirectoryDocument")(
  function* cacheDirectoryDocument(
    nsid: string,
    response: { readonly status: number },
    env: Bindings,
    transport: XrpcRequest
  ) {
    const issuers = env.ISSUER;

    if (
      nsid !== PutDocument.Method.nsid ||
      response.status !== 200 ||
      issuers === undefined
    ) {
      return;
    }

    const { document } = yield* Schema.decodeUnknownEffect(PutDocument.Input)(
      transport.input
    ).pipe(Effect.mapError(() => failure("InvalidRequest")));

    yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () =>
        issuers
          .getByName(issuerInstance)
          .cacheDirectoryDocument(JSON.stringify(document)),
    });
  }
);

const knownXrpc = (path: string, nsid: string) =>
  path.startsWith("/xrpc/") &&
  (methods.has(nsid) || isLookupEvidenceAdmin(nsid));

const seedProcedure = (
  nsid: string,
  request: Request,
  env: Bindings,
  issuer: string
) => {
  if (nsid === seedNameStateNsid) {
    return seedStanding(request, env, issuer);
  }

  return nsid === SeedFromMailbox.Method.nsid
    ? seedFromMailboxRequest(request, env, issuer)
    : undefined;
};

interface RequestScope extends FailureScope {
  lookupEvidence?: {
    readonly writer: () => LookupEvidenceWriter;
    readonly claim: PeerLookupClaimValue;
    readonly did: string;
    readonly trace: LookupTrace;
  };
}

const decodePeerParams = (url: URL) =>
  Peer.decodeParams([...url.searchParams.entries()]).pipe(
    Effect.mapError(() => failure("InvalidRequest"))
  );

const peerResponse = Effect.fn("Mailbox.peerResponse")(function* peerResponse(
  request: Request,
  url: URL,
  env: Bindings,
  issuer: string,
  scope: RequestScope,
  tagged?: {
    readonly tag: typeof PeerLookupTag.Type;
    readonly observation: LookupDispatchObservation;
  }
) {
  if (request.method !== "GET") {
    return yield* Effect.fail(failure("InvalidRequest"));
  }

  const params =
    tagged === undefined
      ? yield* decodePeerParams(url)
      : { did: tagged.observation.candidate };

  const directory = env.ISSUER;
  const trace = tagged?.observation.trace;

  if (directory !== undefined && tagged !== undefined) {
    scope.lookupEvidence = {
      claim: { ...tagged.tag, serviceDid: issuer },
      did: params.did,
      trace: tagged.observation.trace,
      writer: () => directory.getByName(issuerInstance),
    };
  }

  const state =
    directory === undefined
      ? {
          directory: directoryMode(env.NAME_STATE_VIEWS),
          document: undefined,
          retirement: undefined,
        }
      : yield* mailboxCall(() => {
          const singleton = directory.getByName(issuerInstance);

          const ordinary = () =>
            singleton.directoryPeerState(params.did, env.NAME_STATE_VIEWS);

          return trace === undefined
            ? ordinary()
            : observeIssuerRead(
                trace,
                () =>
                  singleton.observeDirectoryPeerState(
                    params.did,
                    env.NAME_STATE_VIEWS
                  ),
                ordinary
              );
        });

  const document = yield* peerDocument(
    env,
    issuer,
    params.did,
    state.document,
    trace
  );

  const value = { directory: state.directory, document };

  if (state.retirement !== undefined) {
    Object.assign(value, { retired: retiredOutput(state.retirement) });
  }

  const output = yield* Schema.decodeUnknownEffect(Peer.Output)(value).pipe(
    Effect.mapError(() => failure("MailboxUnavailable", 503))
  );

  return Response.json(yield* Schema.encodeEffect(Peer.Output)(output));
});

interface PeerLookupProbe {
  readonly duplicate: boolean;
  readonly observation: LookupDispatchObservation | undefined;
  readonly tag: typeof PeerLookupTag.Type;
}

const peerLookupProbe = Effect.fn("Mailbox.peerLookupProbe")(
  function* peerLookupProbe(
    request: Request,
    url: URL,
    context?: Pick<ExecutionContext, "waitUntil">
  ) {
    if (
      context === undefined ||
      url.pathname !== Peer.Method.path ||
      request.method !== "GET"
    ) {
      return Option.none<PeerLookupProbe>();
    }

    const tag = lookupTag(request.headers);

    if (tag === null) {
      return Option.none<PeerLookupProbe>();
    }

    const duplicate = url.searchParams.getAll("did").length > 1;
    const decoded = yield* Effect.option(decodePeerParams(url));

    const observation = decoded.pipe(
      Option.map(({ did }) => ({ candidate: did, trace: newLookupTrace() })),
      Option.getOrUndefined
    );

    return Option.some({ duplicate, observation, tag });
  }
);

const matchedPeerLookup = Effect.fn("Mailbox.matchedPeerLookup")(
  function* matchedPeerLookup(
    env: Bindings,
    probe: PeerLookupProbe | undefined,
    issuer: string,
    context: Pick<ExecutionContext, "waitUntil"> | undefined
  ) {
    const directory = env.ISSUER;

    if (
      probe === undefined ||
      directory === undefined ||
      context === undefined
    ) {
      return Option.none();
    }

    const claim = { ...probe.tag, serviceDid: issuer };
    const writer = () => directory.getByName(issuerInstance);

    const active = yield* mailboxCall(() =>
      writer().activePeerLookup(claim, bundle.commit)
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Boolean)),
      Effect.timeoutOrElse({
        duration: Duration.millis(armCheckMillis),
        orElse: () => Effect.fail("armCheckFailed" as const),
      }),
      Effect.option
    );

    if (Option.isNone(active)) {
      const services = yield* Effect.context();
      yield* Effect.try(() => {
        context.waitUntil(
          Effect.runPromiseWith(services)(
            faultLookupCapture(writer, claim, bundle.commit, "armCheckFailed")
          )
        );
      }).pipe(Effect.ignore);
    }

    if (!Option.getOrElse(active, () => false)) {
      return Option.none();
    }

    if (probe.duplicate) {
      return yield* failure("DuplicatePeerLookupDid", 400);
    }

    return Option.fromNullishOr(probe.observation).pipe(
      Option.map((observation) => ({ observation, tag: probe.tag }))
    );
  }
);

const xrpcDocuments = (env: Bindings, nsid: string) =>
  isLookupEvidenceAdmin(nsid)
    ? Effect.succeed(peerLookupOperatorDocuments(env))
    : requestDocuments(env, nsid);

const lookupEnvironment = (
  env: Bindings,
  probe: Pick<PeerLookupProbe, "observation"> | undefined,
  active: boolean
) =>
  probe?.observation === undefined
    ? env
    : withLookupBindings(
        env,
        () => probe.observation,
        () => active
      );

const handleRequest = (
  request: Request,
  env: Bindings,
  scope: RequestScope,
  context?: Pick<ExecutionContext, "waitUntil">
): Effect.Effect<Response, Schema.SchemaError | XrpcFailure> =>
  Effect.gen(function* handle() {
    const url = new URL(request.url);

    const probe = Option.getOrUndefined(
      yield* peerLookupProbe(request, url, context)
    );

    if (url.pathname === "/.well-known/rat-king/version") {
      return Response.json(bundle);
    }

    const nsid = url.pathname.slice("/xrpc/".length);

    if (url.pathname === SubscribeTraffic.Method.path) {
      return yield* Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () => env.MAILBOX.getByName(trafficDid).fetch(request),
      });
    }

    if (url.pathname === Subscribe.Method.path) {
      const params = yield* Subscribe.decodeParams([
        ...url.searchParams.entries(),
      ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

      scope.recipient = params.recipientDid;

      return yield* Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () => env.MAILBOX.getByName(params.recipientDid).fetch(request),
      });
    }

    if (!knownXrpc(url.pathname, nsid)) {
      return Response.json({ error: "InvalidRequest" }, { status: 404 });
    }

    const evidenceAdmin = isLookupEvidenceAdmin(nsid);

    const authEnv = lookupEnvironment(env, probe, false);

    const documents = yield* xrpcDocuments(authEnv, nsid);

    const issuer = yield* authenticate({
      audience: `${env.SERVICE_DID}#mailbox`,
      authorization: request.headers.get("authorization"),
      now: yield* Clock.currentTimeMillis,
      nsid,
    }).pipe(
      Effect.provide(Layer.merge(documents, replayLayer(env))),
      Effect.tap((caller) => ordinaryCaller(env, caller))
    );

    if (evidenceAdmin) {
      return yield* peerLookupAdmin(
        request,
        url,
        env,
        issuer,
        nsid,
        context !== undefined
      ).pipe(Effect.provide(documents));
    }

    const seed = seedProcedure(nsid, request, env, issuer);

    if (seed !== undefined) {
      return yield* seed;
    }

    if (nsid === Peer.Method.nsid) {
      const tagged = Option.getOrUndefined(
        yield* matchedPeerLookup(env, probe, issuer, context)
      );

      const peerEnv = lookupEnvironment(env, tagged, true);

      return yield* peerResponse(request, url, peerEnv, issuer, scope, tagged);
    }

    const trafficResponse = yield* serviceRequest(
      request,
      env,
      nsid,
      issuer,
      scope
    );

    if (trafficResponse !== undefined) {
      return trafficResponse;
    }

    let recipient: string;
    let transport: XrpcRequest;

    if (nsid === List.Method.nsid || nsid === Resolve.Method.nsid) {
      if (request.method !== "GET") {
        return yield* Effect.fail(failure("InvalidRequest"));
      }

      if (nsid === List.Method.nsid) {
        const params = yield* List.decodeParams([
          ...url.searchParams.entries(),
        ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

        recipient = params.recipientDid;
        transport = {
          input: undefined,
          method: "GET",
          nsid,
          params: yield* Schema.encodeEffect(List.Params)(params),
        };
      } else {
        const params = yield* Resolve.decodeParams([
          ...url.searchParams.entries(),
        ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

        recipient = params.did;
        transport = {
          input: undefined,
          method: "GET",
          nsid,
          params: yield* Schema.encodeEffect(Resolve.Params)(params),
        };
      }
    } else {
      if (
        request.method !== "POST" ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/json"
      ) {
        return yield* Effect.fail(failure("InvalidRequest"));
      }

      const input = yield* jsonBody(request);

      let resolvedFrom: string | undefined;

      const destination = Effect.gen(function* destination() {
        switch (nsid) {
          case Send.Method.nsid: {
            const sent = yield* Schema.decodeUnknownEffect(Send.Input)(input);

            ({ resolvedFrom } = sent);

            return sent.envelope.aad.recipientDid;
          }

          case Ack.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(Ack.Input)(input))
              .recipientDid;
          }

          case Deliver.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(Deliver.Input)(input))
              .recipientDid;
          }

          case Acquire.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(Acquire.Input)(input))
              .did;
          }

          case Renew.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(Renew.Input)(input)).did;
          }

          case Release.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(Release.Input)(input))
              .did;
          }

          case PutDocument.Method.nsid: {
            return (yield* Schema.decodeUnknownEffect(PutDocument.Input)(input))
              .document.id;
          }

          default: {
            return yield* Effect.fail(failure("InvalidRequest"));
          }
        }
      });

      recipient = yield* destination.pipe(
        Effect.mapError(() => failure("InvalidRequest"))
      );

      yield* confirmSend(env, issuer, resolvedFrom, recipient);
      transport = {
        input: yield* Schema.decodeUnknownEffect(
          Schema.toEncoded(Runtime.Data)
        )(input),
        method: "POST",
        nsid,
        params: undefined,
      };
    }

    scope.recipient = recipient;

    yield* admitRecipient(env, nsid, recipient);

    const response = yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () => env.MAILBOX.getByName(recipient).route(transport, issuer),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RouteResult)),
      Effect.mapError(() => failure("MailboxUnavailable", 503))
    );

    if (response.seq !== undefined) {
      scope.seq = response.seq;
    }

    yield* cacheDirectoryDocument(nsid, response, env, transport);

    if (
      nsid === Send.Method.nsid &&
      response.status === 200 &&
      response.replayed !== true
    ) {
      yield* wakeHosted(env, recipient, response.body, context).pipe(
        Effect.ignore
      );
    }

    return jsonResponse(response.body, response.status);
  });

export const fetchRequest = (
  request: Request,
  env: Bindings,
  context?: Pick<ExecutionContext, "waitUntil">
): Effect.Effect<Response, Schema.SchemaError> => {
  const nsid = new URL(request.url).pathname.slice("/xrpc/".length);

  const scope: RequestScope = {
    method: methods.has(nsid) || isLookupEvidenceAdmin(nsid) ? nsid : "unknown",
  };

  return handleRequest(request, env, scope, context).pipe(
    Effect.tap((response) => logFailure(scope, response)),
    Effect.catchTag("XrpcFailure", (error) => respondToFailure(scope, error)),
    Effect.tap(() => {
      const evidence = scope.lookupEvidence;

      if (evidence === undefined || context === undefined) {
        return Effect.void;
      }

      const { writer, claim, did, trace } = evidence;

      return Effect.try(() => {
        context.waitUntil(
          Effect.runPromise(
            finishLookupEvidence(writer, claim, bundle.commit, did, trace)
          )
        );
      }).pipe(Effect.ignore);
    })
  );
};

export default {
  fetch: (
    request: Request,
    env: Bindings,
    context?: Pick<ExecutionContext, "waitUntil">
  ): Promise<Response> =>
    Effect.runPromise(fetchRequest(request, env, context)),
  scheduled: (
    _controller: ScheduledController,
    env: Bindings,
    context: ExecutionContext
  ) => {
    if (env.ISSUER !== undefined) {
      context.waitUntil(env.ISSUER.getByName(issuerInstance).drainTickets());
    }
  },
};

export { AuthTokens } from "./auth-tokens.ts";

export { Issuer } from "./issuer-object.ts";

export { Desk } from "./desk-object.ts";
