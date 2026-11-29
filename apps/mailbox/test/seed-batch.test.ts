import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { AgentName, nameDid } from "../src/issuer-policy.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import { applySeedBatch } from "../src/name-state-seed.ts";
import { testStoreFor } from "./helpers.ts";

const didTemplate = "did:web:{agent}.pi.example.invalid";

const Count = Schema.Int.check(Schema.isBetween({ maximum: 1e6, minimum: 0 }));

const Standing = Schema.Struct({
  leaseExpiresAt: Count,
  leaseGeneration: Count,
  observedAt: Count,
  version: Count,
});

const documentFor = (did: string): PublicDocument => ({
  authentication: [`${did}#atproto`],
  id: did,
  keyAgreement: [],
  verificationMethod: [
    {
      controller: did,
      id: `${did}#atproto`,
      publicKeyJwk: { crv: "P-256", kty: "EC", x: "x", y: "y" },
    },
  ],
});

const seeded = Effect.fn("Test.seeded")(function* seeded(json: string) {
  const db = yield* testStoreFor("did:web:issuer.example.invalid");
  const store = issuerStore(db.sql);
  const { status } = yield* applySeedBatch(json).pipe(Effect.provide(store));

  const read = (did: string) =>
    IssuerStore.use((index) =>
      index.transaction((tx) => ({
        document: tx.authDocument(did),
        observation: tx.observation(did),
      }))
    ).pipe(Effect.provide(store));

  return { read, status };
});

it.effect.prop(
  "a row whose document and state name different DIDs is refused 400 and writes neither",
  [Arbitrary.schema(AgentName), Arbitrary.schema(AgentName), Standing],
  ([left, right, standing]) =>
    Effect.gen(function* mismatch() {
      const documentDid = nameDid(didTemplate, left);
      const stateDid = nameDid(didTemplate, `${right}-other`);

      const { read, status } = yield* seeded(
        JSON.stringify({
          rows: [
            {
              document: documentFor(documentDid),
              state: { ...standing, did: stateDid, retirement: null },
            },
          ],
        })
      );

      expect(status).toBe(400);
      expect(yield* read(documentDid)).toEqual({
        document: undefined,
        observation: undefined,
      });
      expect(yield* read(stateDid)).toEqual({
        document: undefined,
        observation: undefined,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "full rows still seed both the document and the standing",
  [Arbitrary.schema(AgentName), Standing],
  ([name, standing]) =>
    Effect.gen(function* fullRow() {
      const did = nameDid(didTemplate, name);
      const state = { ...standing, did, retirement: null };

      const { read, status } = yield* seeded(
        JSON.stringify({ rows: [{ document: documentFor(did), state }] })
      );

      expect(status).toBe(200);
      expect(yield* read(did)).toEqual({
        document: documentFor(did),
        observation: state,
      });
    }).pipe(Effect.scoped)
);
