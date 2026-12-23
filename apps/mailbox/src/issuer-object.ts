/* oxlint-disable promise/prefer-await-to-callbacks, typescript/promise-function-async -- Durable Object RPC methods return the Effect runtime promise directly. */
import { AsyncLocalStorage } from "node:async_hooks";

import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Option, Schema } from "effect";

import type { Bindings } from "./bindings.ts";
import { bundle } from "./bundle.ts";
import { backfillDocumentJson } from "./directory-backfill.ts";
import {
  BOOTSTRAP_TTL_MILLIS,
  configuredDocuments,
  didAllowlist,
} from "./documents.ts";
import { nameDid, PreservedDocument } from "./issuer-policy.ts";
import { routeIssuer } from "./issuer-runtime.ts";
import { IssuerStore, issuerStore } from "./issuer-store.ts";
import type { IssuerTransaction } from "./issuer-store.ts";
import { issuerConfig } from "./issuer.ts";
import {
  directoryMode,
  isDirectoryMethod,
  projectionViews,
} from "./list-names.ts";
import { applySeedBatch } from "./name-state-seed.ts";
import { NameState } from "./name-state.ts";
import { drainTickets } from "./name-tickets.ts";
import { lookupReach, withLookupBindings } from "./peer-lookup-dispatch.ts";
import type { LookupDispatchObservation } from "./peer-lookup-dispatch.ts";
import { newLookupTrace } from "./peer-lookup-evidence.ts";
import type {
  LookupTrace,
  PeerLookupArmValue,
  PeerLookupClaimValue,
  PeerLookupPermit,
  ReceiptDraft,
  ReceiptFault,
} from "./peer-lookup-evidence.ts";

export { issuerInstance } from "./issuer-policy.ts";

export class Issuer extends DurableObject<Bindings> {
  private readonly store;
  private bootstrapFreshUntil = 0;
  private readonly omissions = new Map<string, number>();
  private readonly lookupScope: AsyncLocalStorage<LookupDispatchObservation>;

  constructor(ctx: DurableObjectState, env: Bindings) {
    const scope = new AsyncLocalStorage<LookupDispatchObservation>();

    super(
      ctx,
      withLookupBindings(
        env,
        () => scope.getStore(),
        () => true
      )
    );
    this.lookupScope = scope;
    this.store = issuerStore({
      exec: (query: string, ...values: readonly (string | number)[]) =>
        ctx.storage.sql.exec(query, ...values),
      transaction: <A>(operation: () => A) =>
        ctx.storage.transactionSync(operation),
    });
  }

  observeStanding(json: string) {
    const state = Schema.decodeSync(Schema.fromJsonString(NameState))(json);

    return Effect.runPromise(
      IssuerStore.use((store) =>
        store.transaction((tx) => tx.observe(state))
      ).pipe(Effect.provide(this.store))
    );
  }

  cacheDirectoryDocument(json: string) {
    const document = Schema.decodeSync(
      Schema.fromJsonString(PreservedDocument)
    )(json);

    return Effect.runPromise(
      IssuerStore.use((store) =>
        store.transaction((tx) => {
          tx.cacheAuthDocument(document);
        })
      ).pipe(Effect.provide(this.store))
    );
  }

  backfillDirectoryDocument(json: string, write: boolean, did: string) {
    return Effect.runPromise(
      backfillDocumentJson(json, write, did).pipe(Effect.provide(this.store))
    );
  }

  private observeLookup<A>(candidate: string, use: () => Promise<A>) {
    const trace = newLookupTrace();

    return this.lookupScope.run({ candidate, trace }, () =>
      Effect.runPromise(
        Effect.promise(use).pipe(
          Effect.map((value) => ({ reach: lookupReach(trace), value }))
        )
      )
    );
  }

  observeDirectoryBootstrap(candidate: string, configured?: string) {
    return this.observeLookup(candidate, () =>
      this.directoryBootstrap(configured)
    );
  }

  observeDirectoryDocument(candidate: string, did: string) {
    return this.observeLookup(candidate, () => this.directoryDocument(did));
  }

  observeDirectoryPeerState(did: string, configured?: string) {
    return this.observeLookup(did, () =>
      this.directoryPeerState(did, configured)
    );
  }

  seedNameState(json: string, caller: string) {
    if (!didAllowlist(this.env.OPERATOR_DIDS).includes(caller)) {
      return Promise.resolve({ status: 403 });
    }

    return Effect.runPromise(
      applySeedBatch(json).pipe(Effect.provide(this.store))
    );
  }

  directoryDocument(did: string) {
    return Effect.runPromise(
      IssuerStore.use((store) =>
        store.transaction((tx) => {
          const doc = tx.authDocument(did);

          return doc === undefined ? undefined : JSON.stringify(doc);
        })
      ).pipe(Effect.provide(this.store))
    );
  }

  private configuredDirectoryMode(configured?: string) {
    const local = directoryMode(this.env.NAME_STATE_VIEWS);
    const request = directoryMode(configured);

    if (local === "projected" || request === "projected") {
      return "projected";
    }

    return local === "degraded" ? local : request;
  }

  private resolveDirectoryBootstrap(configured?: string) {
    const mode = this.configuredDirectoryMode(configured);

    return IssuerStore.use((store) =>
      store.transaction((tx) => tx.directoryBootstrap(mode))
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (mode === "projected") {
            this.bootstrapFreshUntil = Number.POSITIVE_INFINITY;
          }
        })
      )
    );
  }

  private peerLookupOperation<A>(
    operation: (tx: IssuerTransaction["peerLookup"], now: number) => A
  ) {
    return Effect.gen(function* peerLookupOperation() {
      const now = yield* Clock.currentTimeMillis;
      const store = yield* IssuerStore;

      return yield* store.transaction((tx) => operation(tx.peerLookup, now));
    }).pipe(Effect.provide(this.store));
  }

  armPeerLookup(arm: PeerLookupArmValue, caller: string) {
    if (
      !didAllowlist(this.env.OPERATOR_DIDS).includes(caller) ||
      arm.issuerCommit !== bundle.commit
    ) {
      return Promise.resolve("forbidden" as const);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => tx.arm(arm, now))
    );
  }

  discardPeerLookup(correlationId: string, force: boolean, caller: string) {
    if (!didAllowlist(this.env.OPERATOR_DIDS).includes(caller)) {
      return Promise.resolve("forbidden" as const);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx) => tx.discard(correlationId, force))
    );
  }

  readPeerLookup(correlationId: string, close: boolean, caller: string) {
    if (!didAllowlist(this.env.OPERATOR_DIDS).includes(caller)) {
      return Promise.resolve(null);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => {
        try {
          return tx.read(correlationId, close, now);
        } catch (error) {
          if (Schema.isSchemaError(error)) {
            return "corrupt" as const;
          }

          throw error;
        }
      })
    );
  }

  faultPeerLookupCapture(
    claim: PeerLookupClaimValue,
    workerCommit: string,
    reason: "armCheckFailed" | "reserveFailed"
  ) {
    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => {
        tx.faultCapture(claim, workerCommit, bundle.commit, reason, now);
      })
    );
  }

  activePeerLookup(claim: PeerLookupClaimValue, workerCommit: string) {
    if (workerCommit !== bundle.commit) {
      return Promise.resolve(false);
    }

    return Effect.runPromise(
      Effect.gen(function* activeLookup() {
        const now = yield* Clock.currentTimeMillis;
        const store = yield* IssuerStore;

        return yield* store.activeLookup(claim, workerCommit, now);
      }).pipe(Effect.provide(this.store))
    );
  }

  reservePeerLookup(claim: PeerLookupClaimValue, workerCommit: string) {
    return Effect.runPromise(
      Effect.gen(function* reserveLookup() {
        const now = yield* Clock.currentTimeMillis;
        const store = yield* IssuerStore;

        return yield* store.reserveLookup(
          claim,
          workerCommit,
          bundle.commit,
          now
        );
      }).pipe(
        Effect.provide(this.store),
        Effect.catchCause(() => Effect.succeed(null))
      )
    );
  }

  private withLookupCommit<A>(
    permit: PeerLookupPermit,
    fallback: A,
    operation: (tx: IssuerTransaction["peerLookup"], now: number) => A
  ) {
    return this.peerLookupOperation((tx, now) => {
      if (permit.issuerCommit !== bundle.commit) {
        tx.invalidate(permit, "commitMismatch", null);

        return fallback;
      }

      return operation(tx, now);
    });
  }

  stagePeerLookupReceipt(permit: PeerLookupPermit, row: ReceiptDraft) {
    return Effect.runPromise(
      this.withLookupCommit(permit, false, (tx, now) =>
        tx.stage(permit, row, now)
      )
    );
  }

  confirmPeerLookupReceipt(permit: PeerLookupPermit) {
    return Effect.runPromise(
      this.withLookupCommit(permit, false, (tx, now) => tx.confirm(permit, now))
    );
  }

  sealPeerLookupReceipt(permit: PeerLookupPermit) {
    return Effect.runPromise(
      this.withLookupCommit(permit, null, (tx, now) => {
        tx.seal(permit, now);

        return null;
      }).pipe(Effect.asVoid)
    );
  }

  invalidatePeerLookupWindow(
    permit: PeerLookupPermit,
    reason: ReceiptFault,
    dispatch: LookupTrace["dispatch"]
  ) {
    return Effect.runPromise(
      this.withLookupCommit(permit, null, (tx) => {
        tx.invalidate(permit, reason, dispatch);

        return null;
      }).pipe(Effect.asVoid)
    );
  }

  protected readPeerForLookup(did: string, refreshCutover: boolean) {
    return IssuerStore.use((store) => store.readPeer(did, refreshCutover)).pipe(
      Effect.provide(this.store)
    );
  }

  directoryPeerState(did: string, configured?: string) {
    const mode = this.configuredDirectoryMode(configured);

    return Effect.runPromise(
      Effect.gen({ self: this }, function* peerState() {
        const now = yield* Clock.currentTimeMillis;

        const refreshCutover =
          mode === "bootstrap" && now >= this.bootstrapFreshUntil;

        const { cutover, document, retirement } = yield* this.readPeerForLookup(
          did,
          refreshCutover
        );

        if (
          refreshCutover &&
          this.bootstrapFreshUntil !== Number.POSITIVE_INFINITY
        ) {
          this.bootstrapFreshUntil = cutover
            ? Number.POSITIVE_INFINITY
            : now + BOOTSTRAP_TTL_MILLIS;
        }

        const directory =
          mode === "bootstrap" &&
          this.bootstrapFreshUntil === Number.POSITIVE_INFINITY
            ? ("degraded" as const)
            : mode;

        return { directory, document, retirement };
      }).pipe(Effect.provide(this.store))
    );
  }

  directoryBootstrap(configured?: string) {
    return Effect.runPromise(
      this.resolveDirectoryBootstrap(configured).pipe(
        Effect.provide(this.store)
      )
    );
  }

  drainTickets() {
    return Effect.runPromise(
      this.resolveDirectoryBootstrap().pipe(
        Effect.andThen(drainTickets(this.env.MAILBOX)),
        Effect.asVoid,
        Effect.provide(this.store)
      )
    );
  }

  lookupName(name: string) {
    return Effect.runPromise(
      Effect.gen(function* lookupName() {
        const store = yield* IssuerStore;

        return yield* store.transaction((tx) => tx.binding(name)?.did);
      }).pipe(Effect.provide(this.store))
    );
  }

  deskParent(did: string) {
    const { env } = this;

    return Effect.runPromise(
      IssuerStore.use((store) =>
        store.transaction((tx) => {
          const resolve = (name: string) =>
            tx.binding(name)?.did ??
            Option.getOrUndefined(
              issuerConfig(env.ISSUER_DID_TEMPLATE, env.ISSUER_RESERVED).pipe(
                Option.map(({ didTemplate }) => nameDid(didTemplate, name)),
                Option.filter((candidate) =>
                  configuredDocuments(env).some(({ id }) => id === candidate)
                )
              )
            );

          return Option.getOrUndefined(
            Option.fromNullishOr(tx.parentName(did)).pipe(Option.map(resolve))
          );
        })
      ).pipe(Effect.provide(this.store))
    );
  }

  route(request: XrpcRequest, caller: string, configured?: string) {
    const { env } = this;
    const documents = configuredDocuments(env);

    return Effect.runPromise(
      (isDirectoryMethod(request.nsid)
        ? this.resolveDirectoryBootstrap(configured)
        : Effect.succeed(false)
      ).pipe(
        Effect.flatMap((bootstrap) =>
          routeIssuer({
            bootstrap,
            caller,
            documents,
            mailboxes: env.MAILBOX,
            omissions: this.omissions,
            policy: {
              config: issuerConfig(
                env.ISSUER_DID_TEMPLATE,
                env.ISSUER_RESERVED
              ),
              operators: didAllowlist(env.OPERATOR_DIDS),
              staticDids: new Set(documents.map(({ id }) => id)),
            },
            request,
            store: this.store,
            views: projectionViews(configured ?? env.NAME_STATE_VIEWS),
          })
        ),
        Effect.provide(this.store)
      )
    );
  }
}
