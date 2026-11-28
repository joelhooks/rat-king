import { it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import { Data } from "../../../packages/lexicon/src/runtime.ts";
import { Transport } from "../../../packages/lexicon/src/transport.ts";
import type {
  Request,
  Response,
} from "../../../packages/lexicon/src/transport.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { findMaintenanceRecipient } from "../../../stacks/nest/maintenance-lookup.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const chosen = (n: number) => `fixture/row-${n}`;

type JsonBody = Extract<Response, { readonly kind: "json" }>["body"];

const json = (body: JsonBody, status = 200): Response => ({
  body,
  kind: "json",
  status,
});

const lookup = (
  name: string,
  respond: (request: Request, page: number) => Response
) =>
  Effect.gen(function* pagedDirectory() {
    const seen: Request["params"][] = [];

    const result = yield* findMaintenanceRecipient(name).pipe(
      Effect.provideService(
        Transport,
        Transport.of({
          request: (request) =>
            Effect.sync(() => {
              seen.push(request.params);

              return respond(request, seen.length);
            }),
        })
      ),
      Effect.result
    );

    return { result, seen };
  });

const row = (name: string) =>
  Effect.gen(function* validRow() {
    const peer = yield* identity("did:web:desk-fixture.example.invalid");
    const doc = yield* document(peer);

    return {
      did: peer.did,
      document: yield* Schema.encodeEffect(Data)(doc),
      name,
    };
  });

it.effect.prop(
  "a directory cursor is passed through exactly without changing the lookup target or page shape",
  [count],
  ([n]) =>
    Effect.gen(function* continuedLookup() {
      const name = chosen(n);
      const cursor = `fixture cursor ${n}`;

      const { seen } = yield* lookup(name, (_, page) =>
        json(page === 1 ? { cursor, names: [] } : { names: [] })
      );

      expect(seen).toEqual([
        { all: true, limit: 20, match: name },
        { all: true, cursor, limit: 20, match: name },
      ]);
    })
);

it.effect.prop(
  "an exact active row on a later page resolves immediately, even if more results exist",
  [count, Schema.Literals([2, 3, 4])],
  ([n, found]) =>
    Effect.gen(function* exactMatch() {
      const name = chosen(n);
      const match = yield* row(name);

      const { result, seen } = yield* lookup(name, (_, page) =>
        json({ cursor: `page-${page}`, names: page === found ? [match] : [] })
      );

      expect(Result.getOrThrow(result)).toMatchObject({ did: match.did, name });
      expect(seen).toHaveLength(found);
    }),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "a page with more rows than requested is untrusted even when it contains an exact valid match",
  [count, Schema.Int.check(Schema.isBetween({ maximum: 28, minimum: 21 }))],
  ([n, size]) =>
    Effect.gen(function* oversizedPage() {
      const name = chosen(n);
      const match = yield* row(name);

      const names = [
        match,
        ...Array.from({ length: size - 1 }, (_, index) => ({
          ...match,
          name: `near-${index}`,
        })),
      ];

      expect((yield* lookup(name, () => json({ names }))).result._tag).toBe(
        "Failure"
      );
    }),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "a valid directory payload on non-success status never proves an authoritative miss",
  [count, Schema.Literals([201, 404, 429, 503])],
  ([n, status]) =>
    Effect.gen(function* statusWins() {
      expect(
        (yield* lookup(chosen(n), () => json({ names: [] }, status))).result
          ._tag
      ).toBe("Failure");
    })
);

it.effect.prop(
  "a descending cursor invalidates evidence even when the next page has an exact match",
  [count],
  ([n]) =>
    Effect.gen(function* descendingCursor() {
      const name = chosen(n);
      const match = yield* row(name);

      const { result, seen } = yield* lookup(name, (_, page) =>
        json(
          page === 1
            ? { cursor: `b-${n}`, names: [] }
            : { cursor: `a-${n}`, names: [match] }
        )
      );

      expect(result._tag).toBe("Failure");
      expect(seen).toHaveLength(2);
    }),
  { arbitrary: { runs: 10 } }
);
