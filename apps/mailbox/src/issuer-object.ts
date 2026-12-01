/* oxlint-disable promise/prefer-await-to-callbacks, typescript/promise-function-async -- Durable Object RPC methods return the Effect runtime promise directly. */
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { DurableObject } from "cloudflare:workers";
import { Effect, Option, Schema } from "effect";

import type { Bindings } from "./bindings.ts";
import { backfillDocumentJson } from "./directory-backfill.ts";
import { configuredDocuments, didAllowlist } from "./documents.ts";
import { nameDid, PreservedDocument } from "./issuer-policy.ts";
import { routeIssuer } from "./issuer-runtime.ts";
import { IssuerStore, issuerStore } from "./issuer-store.ts";
import { issuerConfig } from "./issuer.ts";
import {
  directoryMode,
  isDirectoryMethod,
  projectionViews,
} from "./list-names.ts";
import { applySeedBatch } from "./name-state-seed.ts";
import { NameState } from "./name-state.ts";
import { drainTickets } from "./name-tickets.ts";

export { issuerInstance } from "./issuer-policy.ts";

export class Issuer extends DurableObject<Bindings> {
  private readonly store;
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
    );
  }

  directoryPeerState(did: string, configured?: string) {
    const mode = this.configuredDirectoryMode(configured);

    return Effect.runPromise(
      IssuerStore.use((store) =>
        store.transaction((tx) => {
          const bootstrap = tx.directoryBootstrap(mode);
          const observed = tx.observation(did);

          const directory =
            mode === "bootstrap" && !bootstrap ? "degraded" : mode;

          return {
            directory,
            retirement:
              observed === undefined
                ? tx.retiredDid(did)
                : (observed.retirement ?? undefined),
          };
        })
      ).pipe(Effect.provide(this.store))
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
