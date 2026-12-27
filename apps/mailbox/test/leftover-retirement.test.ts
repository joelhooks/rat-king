/* oxlint-disable typescript/promise-function-async -- The fake cell returns settled RPC promises. */
import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { routeIssuer } from "../src/issuer-runtime.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import { projectionViews } from "../src/list-names.ts";
import { testStoreFor } from "./helpers.ts";

const operator = "did:web:operator.example.invalid";

const holder = "did:web:holder.example.invalid";

const bystander = "did:web:bystander.example.invalid";

const active = "did:web:active.example.invalid";

const name = "holder";

const unused = () => Promise.reject(new Error("unused"));

const cells = {
  getByName: () => ({
    applyStandingTicket: unused,
    leftUnread: unused,
    retirement: unused,
    standing: unused,
    standingRevision: unused,
    storeDocument: unused,
  }),
};

const standing = {
  did: holder,
  leaseExpiresAt: 0,
  leaseGeneration: 0,
};

const retired = Effect.fn("Leftover.retired")(function* retired(
  retiredAt: number
) {
  yield* TestClock.setTime(100);
  const { sql } = yield* testStoreFor(operator);
  const store = issuerStore(sql);
  const retirement = { by: operator, name, retiredAt };

  yield* IssuerStore.use((db) =>
    db.transaction((tx) => {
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
      tx.observe({
        ...standing,
        observedAt: retiredAt,
        retirement,
        version: 1,
      });
      tx.retire({ ...retirement, did: holder });
    })
  ).pipe(Effect.provide(store));

  return store;
});

const returned = Effect.fn("Leftover.returned")(function* returned() {
  const store = yield* retired(50);

  yield* IssuerStore.use((db) =>
    db.transaction((tx) =>
      tx.observe({
        ...standing,
        leaseExpiresAt: 200,
        leaseGeneration: 1,
        observedAt: 60,
        retirement: null,
        version: 2,
      })
    )
  ).pipe(Effect.provide(store));

  return store;
});

it.effect.each([
  { bootstrap: true, list: "bootstrap", views: undefined },
  { bootstrap: false, list: "later", views: undefined },
  { bootstrap: false, list: "projected", views: "names,retired,snapshot" },
])(
  "a holder who took a retired name's lease again is in the $list active name list before anyone resolves the name",
  ({ bootstrap, views }) =>
    Effect.gen(function* listed() {
      const { body } = yield* routeIssuer({
        bootstrap,
        caller: operator,
        mailboxes: cells,
        policy: {
          config: Option.none(),
          operators: [operator],
          staticDids: new Set(),
        },
        request: {
          input: undefined,
          method: "GET",
          nsid: ListNames.Method.nsid,
          params: {},
        },
        store: yield* returned(),
        views: projectionViews(views),
      });

      const { names } = yield* Schema.decodeEffect(
        Schema.fromJsonString(ListNames.Output)
      )(body);

      expect(names.map((entry) => entry.name)).toEqual([name]);
    }).pipe(Effect.scoped)
);

it.effect(
  "the peer document stops calling a returned holder retired before anyone resolves the name",
  () =>
    Effect.gen(function* peer() {
      const { retirement } = yield* IssuerStore.use((db) =>
        db.readPeer(holder, false)
      ).pipe(Effect.provide(yield* returned()));

      expect(retirement).toBeUndefined();
    }).pipe(Effect.scoped)
);

const At = Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 1 }));

const Seen = Schema.Struct({
  observedAt: At,
  recordedAgain: Schema.Boolean,
  retired: Schema.Boolean,
  version: At,
});

it.effect.prop(
  "a retirement record is dropped only when its own holder's newest undisputed standing is unretired and no older than the record",
  {
    retiredAt: At,
    seen: Schema.Array(Seen).check(Schema.isMaxLength(4)),
  },
  ({ retiredAt, seen }) =>
    Effect.gen(function* dropped() {
      const store = yield* retired(retiredAt);

      const other = {
        by: operator,
        did: bystander,
        name: "bystander",
        retiredAt,
      };

      yield* IssuerStore.use((db) =>
        db.transaction((tx) => {
          tx.retire(other);
          tx.observe({
            ...standing,
            did: active,
            observedAt: 3,
            retirement: null,
            version: 1,
          });
        })
      ).pipe(Effect.provide(store));

      let newest = {
        observedAt: retiredAt,
        retired: true,
        trusted: true,
        version: 1,
      };

      let recorded = true;

      for (const next of seen) {
        const kept = yield* IssuerStore.use((db) =>
          db.transaction((tx) => {
            if (next.recordedAgain) {
              tx.retire({ by: operator, did: holder, name, retiredAt });
            }

            tx.observe({
              ...standing,
              observedAt: next.observedAt,
              retirement: next.retired
                ? { by: operator, name, retiredAt }
                : null,
              version: next.version,
            });

            return {
              bystander: tx.retiredEntry(other.name) !== undefined,
              holder: tx.retiredEntry(name) !== undefined,
            };
          })
        ).pipe(Effect.provide(store));

        if (next.version > newest.version) {
          newest = { ...next, trusted: true };
        } else if (
          next.version === newest.version &&
          next.retired !== newest.retired
        ) {
          newest = { ...newest, trusted: false };
        }

        recorded =
          (recorded || next.recordedAgain) &&
          (!newest.trusted || newest.retired || newest.observedAt < retiredAt);
        expect(kept).toEqual({ bystander: true, holder: recorded });
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 1000 } }
);
