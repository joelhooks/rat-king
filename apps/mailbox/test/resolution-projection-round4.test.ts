import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { failure } from "../src/failure.ts";
import { confirmResolution } from "../src/resolution.ts";
import type { IssuerRoute } from "../src/resolution.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const address = (n: number) => `did:web:fixture${n}.example.invalid`;

const role = (n: number) => `role-${n}`;

const reply =
  (body: string, status: number): IssuerRoute =>
  () =>
    Effect.succeed({ body, status });

it.effect.prop(
  "resolution refuses when no issuer is attached instead of treating the route as established",
  [count],
  ([n]) =>
    Effect.gen(function* noRoute() {
      const result = yield* Effect.flip(
        confirmResolution(undefined, role(n), address(n))
      );

      expect(result).toMatchObject({
        error: "MailboxUnavailable",
        status: 503,
      });
    })
);

it.effect.prop(
  "resolution asks the issuer for the original role and only accepts its matching recipient",
  [count, count],
  ([n, m]) =>
    Effect.gen(function* originalRole() {
      const resolved = address(n + m);

      const route: IssuerRoute = (request) =>
        Effect.sync(() => {
          expect(request).toEqual({
            input: undefined,
            method: "GET",
            nsid: "sh.mschf.ratking.identity.resolveRecipient",
            params: { name: role(n) },
          });

          return {
            body: JSON.stringify({
              chain: [role(n), `target-${m}`],
              did: resolved,
              name: `target-${m}`,
            }),
            status: 200,
          };
        });

      yield* confirmResolution(route, role(n), resolved);
    })
);

it.effect.prop(
  "a typed issuer refusal keeps its status and message rather than being flattened into unavailability",
  [count, Schema.Literals([403, 404, 409])],
  ([n, status]) =>
    Effect.gen(function* issuerRefusal() {
      const message = `fixture-${n} refused`;

      const result = yield* Effect.flip(
        confirmResolution(
          reply(JSON.stringify({ error: "Retired", message }), status),
          role(n),
          address(n)
        )
      );

      expect(result).toMatchObject({ error: "Retired", message, status });
    })
);

it.effect.prop(
  "an issuer refusal with no message uses its error code as the explanation",
  [count, Schema.Literals([401, 403, 409])],
  ([n, status]) =>
    Effect.gen(function* missingMessage() {
      const result = yield* Effect.flip(
        confirmResolution(
          reply('{"error":"Forbidden"}', status),
          role(n),
          address(n)
        )
      );

      expect(result).toMatchObject({
        error: "Forbidden",
        message: "Forbidden",
        status,
      });
    })
);

it.effect.prop(
  "unstructured issuer responses are reported as unavailable on both success and failure status",
  [count, Schema.Literals([200, 403, 409, 502])],
  ([n, status]) =>
    Effect.gen(function* malformedReply() {
      const result = yield* Effect.flip(
        confirmResolution(reply(`fixture ${n}`, status), role(n), address(n))
      );

      expect(result).toMatchObject({
        error: "MailboxUnavailable",
        status: 503,
      });
    })
);

it.effect.prop(
  "an issuer transport refusal remains a typed failure without inventing resolution evidence",
  [count],
  ([n]) =>
    Effect.gen(function* transportRefusal() {
      const refusal = failure("AuthRequired", 401, `fixture ${n} not attached`);

      const result = yield* Effect.flip(
        confirmResolution(() => Effect.fail(refusal), role(n), address(n))
      );

      expect(result).toBe(refusal);
    })
);
