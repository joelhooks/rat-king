import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { ruleVerdict, senderName } from "../src/attend.ts";
import { didFor, verifiedSender } from "../src/name.ts";
import { template } from "./client-rule-inputs.ts";

const name = Schema.String.check(
  Schema.isPattern(/^[a-z]{1,8}(?:\/[a-z]{1,8})?$/u)
);

const rule = (from: string) => [
  { id: "named", match: { from }, route: "wake" as const },
];

it.prop(
  "the signing DID names the sender when the directory does not: a rule for the signer fires and a rule for a forged claim does not",
  [name, name],
  ([signer, claimed]) => {
    const did = didFor(template, {}, signer);
    const known = Option.none<string>();

    const verified = verifiedSender({
      claimed,
      did,
      known,
      reserved: {},
      template,
    });

    const sender = senderName({
      claimed,
      did,
      known,
      reserved: {},
      template,
      verified,
    });

    const arrival = {
      from: claimed,
      kind: "message" as const,
      sender,
      verified,
    };

    expect(sender).toBe(signer);
    expect(ruleVerdict(arrival, rule(signer), 0)?._tag).toBe("Now");
    expect(ruleVerdict(arrival, rule(claimed), 0)?._tag).toBe(
      claimed === signer ? "Now" : undefined
    );
  }
);

it.prop(
  "a DID from the reserved table names its reserved agent even when it does not fit the template",
  [name, Schema.String.check(Schema.isPattern(/^[a-z]{1,12}$/u))],
  ([reservedName, host]) => {
    const did = `did:web:${host}.reserved.example.invalid`;
    const reserved = { [reservedName]: { did } };

    expect(
      senderName({
        claimed: did,
        did,
        known: Option.none(),
        reserved,
        template,
        verified: false,
      })
    ).toBe(reservedName);
  }
);
