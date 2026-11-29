import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Transport } from "@rat-king/lexicon/transport";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { Effect, FileSystem, Layer, Path, Result, Schema } from "effect";
import * as Digest from "effect/crypto/Digest";
import { expect } from "vitest";

import { seedNameStateNsid } from "../../mailbox/src/name-state-seed.ts";
import { seedNameState } from "../src/seed-name-state.ts";

const Rows = Schema.Int.check(Schema.isBetween({ maximum: 230, minimum: 1 }));

const didOf = (index: number) => `did:web:n${index}.example.invalid`;

const fullRow = (index: number) => ({
  document: {
    authentication: [`${didOf(index)}#atproto`],
    id: didOf(index),
    keyAgreement: [],
    verificationMethod: [
      {
        controller: didOf(index),
        id: `${didOf(index)}#atproto`,
        publicKeyJwk: { crv: "P-256", kty: "EC", x: `x${index}`, y: "y" },
      },
    ],
  },
  state: {
    did: didOf(index),
    leaseExpiresAt: index,
    leaseGeneration: 1,
    observedAt: 10,
    retirement: null,
    version: 2,
  },
});

const run = Effect.fn("Test.seedArtifact")(function* run(rows: unknown[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* fs.makeTempDirectoryScoped(), "seed.json");
  const text = JSON.stringify(rows);
  const requests = new Array<XrpcRequest>();

  yield* fs.writeFileString(file, text);

  const sha256 = yield* (yield* Digest.Digest).digestHex(
    Digest.sha256,
    new TextEncoder().encode(text)
  );

  const outcome = yield* seedNameState(file, sha256).pipe(
    Effect.provideService(
      Transport,
      Transport.of({
        request: (request) =>
          Effect.sync(() => requests.push(request)).pipe(
            Effect.as({ body: { ok: true }, kind: "json", status: 200 })
          ),
      })
    ),
    Effect.result
  );

  return { outcome, requests, sha256 };
});

it.effect.prop(
  "a full-row artifact is sent unchanged in order, at most 100 rows per batch",
  [Rows],
  ([count]) =>
    Effect.gen(function* fullRows() {
      const rows = Array.from({ length: count }, (_, index) => fullRow(index));
      const { outcome, requests, sha256 } = yield* run(rows);

      expect(Result.getOrUndefined(outcome)).toEqual({ rows: count, sha256 });
      expect(requests.every(({ nsid }) => nsid === seedNameStateNsid)).toBe(
        true
      );
      expect(
        requests.map(({ input }) =>
          Schema.decodeUnknownSync(
            Schema.Struct({ rows: Schema.Array(Schema.Unknown) })
          )(input)
        )
      ).toEqual(
        Array.from({ length: Math.ceil(count / 100) }, (_, batch) => ({
          rows: rows.slice(batch * 100, batch * 100 + 100),
        }))
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))
    )
);

it.effect.prop(
  "an artifact with a document for another DID or a repeated DID is refused before any request",
  [Rows, Schema.Literals(["mismatch", "duplicate"])],
  ([count, fault]) =>
    Effect.gen(function* refused() {
      const rows = Array.from({ length: count }, (_, index) => fullRow(index));

      const broken =
        fault === "mismatch"
          ? [...rows, { ...fullRow(count), state: fullRow(count + 1).state }]
          : [...rows, fullRow(0)];

      const { outcome, requests } = yield* run(broken);

      expect(Result.isFailure(outcome)).toBe(true);
      expect(requests).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))
    )
);
