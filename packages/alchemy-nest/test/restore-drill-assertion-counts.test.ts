import { it } from "@effect/vitest";
import { Arbitrary, Data, Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  requireIssuerName,
  requireMailboxCounts,
} from "../../../stacks/nest/restore-drill-proof-assertion.ts";
import { proofFailureMetadata } from "../../../stacks/nest/restore-drill-proof-errors.ts";

it.effect.prop(
  "a restored proof needs the actual issuer identity, never a substitute for a missing record",
  [Schema.Int, Schema.Boolean],
  ([name, present]) =>
    Effect.gen(function* issuer() {
      const did = `did:web:reader${name}.example.invalid`;
      const proof = requireIssuerName(present ? { did } : undefined);

      if (present) {
        expect(yield* proof).toBe(did);
      } else {
        expect((yield* Effect.flip(proof)).assertionCode).toBe(
          "PROOF_NAME_NOT_IN_ISSUER"
        );
      }
    })
);

const Count = Schema.Int.check(
  Schema.isBetween({ maximum: 100_000, minimum: 0 })
);

it.effect.prop(
  "exact count failures preserve assertion, expected, actual and zero-based mailbox position through real Effect causes",
  {
    delta: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))
    ),
    events: Arbitrary.schema(Schema.Boolean),
    expected: Arbitrary.schema(Count),
    mailboxIndex: Arbitrary.schema(Count),
  },
  ({ expected, delta, mailboxIndex, events }) =>
    Effect.gen(function* countFailure() {
      const baseline = { events: expected, messages: expected };

      const changed = events
        ? { ...baseline, events: expected + delta }
        : { ...baseline, messages: expected + delta };

      expect(() => {
        requireMailboxCounts(baseline, baseline, mailboxIndex);
      }).not.toThrow();

      const metadata = yield* Effect.sync(() => {
        requireMailboxCounts(baseline, changed, mailboxIndex);
      }).pipe(
        Effect.matchCause({
          onFailure: (cause) =>
            proofFailureMetadata("primary", cause, {
              lastOk: "fetch-events",
              step: "compare-counts",
            }),
          onSuccess: () => proofFailureMetadata("primary", null),
        })
      );

      expect(metadata).toMatchObject({
        actual: expected + delta,
        assertionCode: events
          ? "EVENT_COUNT_MISMATCH"
          : "MESSAGE_COUNT_MISMATCH",
        expected,
        lastOk: "fetch-events",
        mailboxIndex,
        phase: "primary",
        step: "compare-counts",
        tag: "ProofAssertionFailure",
      });
      expect(metadata.status).toBeUndefined();
    })
);

it.prop(
  "only safe nonnegative integers on assertion faults enter numeric metadata",
  {
    kind: Arbitrary.schema(
      Schema.Literals(["negative", "nan", "infinity", "fraction", "unsafe"])
    ),
    negative: Arbitrary.schema(Schema.Int.check(Schema.isLessThan(0))),
  },
  ({ kind, negative }) => {
    const value = {
      fraction: 0.5,
      infinity: Number.POSITIVE_INFINITY,
      nan: Number.NaN,
      negative,
      unsafe: Number.MAX_SAFE_INTEGER + 1,
    }[kind];

    const fault = Data.taggedEnum<{
      readonly _tag: "ProofAssertionFailure";
      readonly assertionCode: "MESSAGE_COUNT_MISMATCH";
      readonly expected: number;
      readonly actual: number;
      readonly mailboxIndex: number;
    }>().ProofAssertionFailure({
      actual: value,
      assertionCode: "MESSAGE_COUNT_MISMATCH",
      expected: value,
      mailboxIndex: value,
    });

    const metadata = proofFailureMetadata("primary", fault);

    expect(metadata.assertionCode).toBe("MESSAGE_COUNT_MISMATCH");
    expect(metadata.expected).toBeUndefined();
    expect(metadata.actual).toBeUndefined();
    expect(metadata.mailboxIndex).toBeUndefined();
  }
);

it.prop(
  "unrelated HTTP faults cannot attach count or index fields",
  {
    value: Arbitrary.schema(Count),
  },
  ({ value }) => {
    const fault = Data.taggedEnum<{
      readonly _tag: "ProofHttpFailure";
      readonly status: number;
      readonly expected: number;
      readonly actual: number;
      readonly mailboxIndex: number;
    }>().ProofHttpFailure({
      actual: value,
      expected: value,
      mailboxIndex: value,
      status: 409,
    });

    const metadata = proofFailureMetadata("primary", fault);

    expect(metadata.status).toBe(409);
    expect(metadata.expected).toBeUndefined();
    expect(metadata.actual).toBeUndefined();
    expect(metadata.mailboxIndex).toBeUndefined();
  }
);
