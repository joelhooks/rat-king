import { it } from "@effect/vitest";
import { Effect, Logger, Schema } from "effect";
import { CurrentLogAnnotations } from "effect/References";
import { expect } from "vitest";

import {
  logFailure,
  logSocketClaimsFailure,
  respondToFailure,
} from "../src/failure-log.ts";
import { failure } from "../src/failure.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 800, minimum: 1 }));

const status = Schema.Literals([400, 401, 409, 503]);

const scope = { method: "fixture.request" };

const Fields = Schema.Struct({
  detail: Schema.optionalKey(Schema.String),
  error: Schema.String,
  method: Schema.String,
  status: Schema.Number,
});

const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* captureAnnotations() {
    const events: (typeof Fields.Type)[] = [];

    const logger = Logger.make(({ fiber }) => {
      events.push(
        Schema.decodeUnknownSync(Fields)(fiber.getRef(CurrentLogAnnotations), {
          onExcessProperty: "error",
        })
      );
    });

    const result = yield* effect.pipe(Effect.provide(Logger.layer([logger])));

    return { events, result };
  });

it.effect.prop(
  "a failure log clips diagnostic details at 120 characters without clipping its error code",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* clippedDetail() {
      const message = `${n} ${"x".repeat(150)}`;

      const { events } = yield* capture(
        logFailure(
          scope,
          Response.json({ error: "FixtureFailure", message }, { status: code })
        )
      );

      expect(events).toEqual([
        {
          detail: message.slice(0, 120),
          error: "FixtureFailure",
          method: scope.method,
          status: code,
        },
      ]);
    })
);

it.effect.prop(
  "a message identical to its error code is not logged again as detail",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* omitRedundantDetail() {
      const error = `Fixture${"A".repeat(n % 50)}`;

      const { events } = yield* capture(
        logFailure(
          scope,
          Response.json({ error, message: error }, { status: code })
        )
      );

      expect(events).toEqual([{ error, method: scope.method, status: code }]);
    })
);

it.effect.prop(
  "an invalid structured error name contributes neither a raw code nor its detail",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* unknownCode() {
      const { events } = yield* capture(
        logFailure(
          scope,
          Response.json(
            { error: `invalid-${n}`, message: `fixture-${n}` },
            { status: code }
          )
        )
      );

      expect(events).toEqual([
        { error: "Unknown", method: scope.method, status: code },
      ]);
    })
);

const captureCode = (error: string, code: number) =>
  capture(logFailure(scope, Response.json({ error }, { status: code })));

it.effect.prop(
  "an error code must be between one and sixty-four ASCII letters",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* errorWidth() {
      const exact = (n % 2 === 0 ? "A" : "B").repeat(64);

      expect((yield* captureCode(exact, code)).events[0]).toMatchObject({
        error: exact,
      });
      expect((yield* captureCode(`${exact}X`, code)).events[0]).toMatchObject({
        error: "Unknown",
      });
    })
);

it.effect.prop(
  "responding to a refusal does not consume the response body while logging it",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* preservedResponse() {
      const message = `request ${n} refused`;

      const { events, result } = yield* capture(
        respondToFailure(scope, failure("FixtureRefusal", code, message))
      );

      const body: unknown = yield* Effect.promise(result.json.bind(result));
      expect(result.status).toBe(code);
      expect(body).toEqual({ error: "FixtureRefusal", message });
      expect(events).toHaveLength(1);
    })
);

it.effect.prop(
  "a generic socket failure without claims evidence is not labeled as an auth diagnostic",
  [count, status],
  ([n, code]) =>
    Effect.gen(function* noClaims() {
      const { events } = yield* capture(
        logSocketClaimsFailure(
          scope.method,
          failure("FixtureRefusal", code, `fixture-${n}`)
        )
      );

      expect(events).toEqual([]);
    })
);
