/* oxlint-disable promise/prefer-await-to-callbacks, typescript/promise-function-async -- Durable Object RPC methods return the Effect runtime promise directly. */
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
import type { IssuerTransaction, RetiredName } from "./issuer-store.ts";
import { issuerConfig } from "./issuer.ts";
import {
  directoryMode,
  isDirectoryMethod,
  projectionViews,
} from "./list-names.ts";
import { applySeedBatch } from "./name-state-seed.ts";
import { NameState } from "./name-state.ts";
import { drainTickets } from "./name-tickets.ts";
import type {
  LookupTrace,
  PeerLookupArmValue,
  PeerLookupClaimValue,
  PeerLookupPermit,
  ReceiptDraft,
} from "./peer-lookup-evidence.ts";

export { issuerInstance } from "./issuer-policy.ts";

export class Issuer extends DurableObject<Bindings> {
  private readonly store;
  private bootstrapFreshUntil = 0;
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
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
      return Promise.resolve(false);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => tx.arm(arm, now))
    );
  }

  readPeerLookup(correlationId: string, close: boolean, caller: string) {
    if (!didAllowlist(this.env.OPERATOR_DIDS).includes(caller)) {
      return Promise.resolve(null);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => tx.read(correlationId, close, now))
    );
  }

  stagePeerLookupReceipt(permit: PeerLookupPermit, row: ReceiptDraft) {
    if (permit.issuerCommit !== bundle.commit) {
      return Promise.resolve(false);
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => tx.stage(permit, row, now))
    );
  }

  confirmPeerLookupReceipt(permit: PeerLookupPermit, completedAt: number) {
    if (permit.issuerCommit !== bundle.commit) {
      return Promise.resolve();
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx, now) => {
        tx.confirm(permit, completedAt, now);
      })
    );
  }

  invalidatePeerLookupWindow(
    permit: PeerLookupPermit,
    reason: "issuerPositive" | "writeUnacknowledged",
    dispatch: LookupTrace["dispatch"]
  ) {
    if (permit.issuerCommit !== bundle.commit) {
      return Promise.resolve();
    }

    return Effect.runPromise(
      this.peerLookupOperation((tx) => {
        tx.invalidate(permit, reason, dispatch);
      })
    );
  }

  directoryPeerState(
    did: string,
    configured?: string,
    claim?: PeerLookupClaimValue
  ): Promise<{
    readonly directory: string;
    readonly document: string | undefined;
    readonly permit?: PeerLookupPermit;
    readonly retirement: RetiredName | undefined;
  }> {
    const mode = this.configuredDirectoryMode(configured);

    return Effect.runPromise(
      Effect.gen({ self: this }, function* peerState() {
        const now = yield* Clock.currentTimeMillis;
        const store = yield* IssuerStore;

        const refreshCutover =
          mode === "bootstrap" && now >= this.bootstrapFreshUntil;

        const { cutover, document, retirement } = yield* store.readPeer(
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

        if (claim === undefined) {
          return { directory, document, retirement };
        }

        const permit = yield* this.peerLookupOperation((tx, checkedAt) =>
          tx.permit(claim, bundle.commit, checkedAt)
        ).pipe(Effect.orElseSucceed(() => null));

        return permit === undefined || permit === null
          ? { directory, document, retirement }
          : { directory, document, permit, retirement };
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

    return Effect.runPromise(
      (isDirectoryMethod(request.nsid)
        ? this.resolveDirectoryBootstrap(configured)
        : Effect.succeed(false)
      ).pipe(
        Effect.flatMap((bootstrap) =>
          routeIssuer({
            bootstrap,
            caller,
            mailboxes: env.MAILBOX,
            policy: {
              config: issuerConfig(
                env.ISSUER_DID_TEMPLATE,
                env.ISSUER_RESERVED
              ),
              operators: didAllowlist(env.OPERATOR_DIDS),
              staticDids: new Set(configuredDocuments(env).map(({ id }) => id)),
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
