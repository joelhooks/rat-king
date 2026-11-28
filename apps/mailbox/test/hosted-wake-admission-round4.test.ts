import { it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import type { Bindings } from "../src/bindings.ts";
import { wakeHosted } from "../src/hosted-wake.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 800, minimum: 1 }));

const address = (n: number) => `did:web:fixture${n}.example.invalid`;

const unavailable = (): never => {
  throw new Error("unexpected namespace access");
};

const namespace = {
  get: unavailable,
  getByName: unavailable,
  idFromName: unavailable,
  idFromString: unavailable,
  jurisdiction: unavailable,
  newUniqueId: unavailable,
};

const base: Bindings = {
  AUTH_TOKENS: namespace,
  MAILBOX: namespace,
  SERVICE_DID: "did:web:fixture-service.example.invalid",
};

const agents = { getByName: unavailable };

const admission = (
  n: number,
  extra: Readonly<Record<string, string | number>> = {}
) =>
  JSON.stringify({
    receipt: {
      message: { messageId: "3jzfcijpj2z2a", senderDid: address(n + 1000) },
      recipientDid: address(n),
      seq: n,
      state: "accepted",
      ...extra,
    },
  });

it.effect.prop(
  "without a hosted-agent binding delivery does not touch routing configuration",
  [count],
  ([n]) =>
    Effect.gen(function* absentPort() {
      yield* wakeHosted(
        { ...base, HOSTED_AGENTS: "invalid config" },
        address(n),
        "not a receipt"
      );
    })
);

it.effect.prop(
  "nonhosted delivery never examines the receipt, even when one or more peers are hosted",
  [count, count],
  ([n, m]) =>
    Effect.gen(function* unrelatedRecipient() {
      yield* wakeHosted(
        {
          ...base,
          AGENT: agents,
          HOSTED_AGENTS: JSON.stringify([address(n + m), address(n + m + 1)]),
        },
        address(n),
        "not a receipt"
      );
    })
);

it.effect.prop(
  "a configured agent namespace without an enrollment list does not make every recipient hosted",
  [count],
  ([n]) =>
    Effect.gen(function* emptyEnrollment() {
      yield* wakeHosted(
        { ...base, AGENT: agents },
        address(n),
        "not a receipt"
      );
    })
);

it.effect.prop(
  "a delegated admission does not wake the original only because it is hosted",
  [count, count],
  ([n, m]) =>
    Effect.gen(function* delegatedAdmission() {
      yield* wakeHosted(
        { ...base, AGENT: agents, HOSTED_AGENTS: JSON.stringify([address(n)]) },
        address(n),
        admission(n, { delegatedTo: `forward${m}` })
      );
    })
);

it.effect.prop(
  "a hosted target requires a valid typed admission receipt before attempting a wake",
  [
    count,
    Schema.Literals(["no-body", "{}", '{"receipt":{"state":"accepted"}}']),
  ],
  ([n, body]) =>
    Effect.gen(function* typedAdmission() {
      const result = yield* wakeHosted(
        { ...base, AGENT: agents, HOSTED_AGENTS: JSON.stringify([address(n)]) },
        address(n),
        body
      ).pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
    })
);
