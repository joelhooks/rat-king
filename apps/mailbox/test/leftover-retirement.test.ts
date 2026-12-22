/* oxlint-disable typescript/promise-function-async -- The fake cell returns settled RPC promises. */
import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Resolve from "@rat-king/lexicon/identity.resolveRecipient";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { routeIssuer } from "../src/issuer-runtime.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import { projectionViews } from "../src/list-names.ts";
import { testStoreFor } from "./helpers.ts";

const operator = "did:web:operator.example.invalid";

const holder = "did:web:holder.example.invalid";

const name = "holder";

const unused = () => Promise.reject(new Error("unused"));

const retirements = new Map<string, string>();

const cells = {
  getByName: () => ({
    applyStandingTicket: unused,
    retirement: () => Promise.resolve(retirements.get(holder)),
    standing: unused,
    standingRevision: unused,
    storeDocument: unused,
  }),
};

const returned = Effect.fn("Leftover.returned")(function* returned() {
  yield* TestClock.setTime(100);
  const { sql } = yield* testStoreFor(operator);
  const store = issuerStore(sql);

  yield* IssuerStore.use((db) =>
    db.transaction((tx) => {
      const retirement = { by: operator, name, retiredAt: 50 };

      const standing = {
        did: holder,
        leaseExpiresAt: 0,
        leaseGeneration: 0,
        observedAt: 50,
      };

      tx.bind(
        name,
        { did: holder, fingerprint: name, host: operator },
        {
          authentication: [],
          id: holder,
          keyAgreement: [],
          verificationMethod: [],
        }
      );
      tx.retire({ ...retirement, did: holder });
      tx.observe({ ...standing, retirement, version: 1 });
      tx.observe({
        ...standing,
        leaseExpiresAt: 200,
        leaseGeneration: 1,
        retirement: null,
        version: 2,
      });
    })
  ).pipe(Effect.provide(store));

  const call = (
    nsid: string,
    params: Record<string, string>,
    bootstrap: boolean
  ) =>
    routeIssuer({
      bootstrap,
      caller: operator,
      mailboxes: cells,
      policy: {
        config: Option.none(),
        operators: [operator],
        staticDids: new Set(),
      },
      request: { input: undefined, method: "GET", nsid, params },
      store,
      views: projectionViews(),
    });

  return {
    listed: Effect.forEach([true, false], (bootstrap) =>
      call(ListNames.Method.nsid, {}, bootstrap).pipe(
        Effect.flatMap(({ body }) =>
          Schema.decodeEffect(Schema.fromJsonString(ListNames.Output))(body)
        ),
        Effect.map(({ names }) => names.map((entry) => entry.name))
      )
    ),
    resolve: call(Resolve.Method.nsid, { name }, true),
  };
});

const everywhere = [[name], [name]];

it.effect.fails(
  "known primary bug: a holder who took a retired name's lease again is in the active name list before anyone resolves the name",
  () =>
    Effect.gen(function* unresolved() {
      const { listed } = yield* returned();
      expect(yield* listed).toEqual(everywhere);
    }).pipe(Effect.scoped)
);

it.effect(
  "resolving a returned holder's name puts it back in the active name list",
  () =>
    Effect.gen(function* resolved() {
      const { listed, resolve } = yield* returned();
      expect((yield* resolve).status).toBe(200);
      expect(yield* listed).toEqual(everywhere);
    }).pipe(Effect.scoped)
);
