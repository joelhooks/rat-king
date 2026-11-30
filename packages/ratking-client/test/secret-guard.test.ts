import { it } from "@effect/vitest";
import { Effect, Logger, Option, References, Schema } from "effect";
import { expect } from "vitest";

import { guardSecret } from "../src/ratking.ts";
import {
  DETECTORS,
  findSecret,
  guardOutbound,
  GuardOutcomes,
  outboundFields,
  scan,
  SecretField,
  SecretKind,
  secretRefusalPrompt,
} from "../src/secret-guard.ts";
import type {
  OutboundText,
  SecretFieldValue,
  SecretKindValue,
} from "../src/secret-guard.ts";
import {
  Benign,
  benignText,
  evenly,
  Filler,
  labelled,
  LETTERS_ONLY,
  mixed,
  NO_LETTER,
  secretOf,
  Seed,
} from "./secret-inputs.ts";

const Encrypt = Schema.UndefinedOr(Schema.Boolean);

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const Extra = between(0, 2);

const atLeastTwenty = (distinct: number, extra: number) =>
  Math.ceil(20 / distinct) + extra;

const labelledOutcome = (value: string) =>
  guardOutbound({ body: `deploy ${labelled(value)} done` });

const LABELLED_REFUSAL = GuardOutcomes.Refused({
  found: { field: "body", kind: "labelled-secret" },
});

it.prop(
  "a labelled value of 20 or more chars with a digit, a letter and at least 3.5 bits of entropy is refused",
  [between(12, 56), Extra, Seed],
  ([distinct, extra, seed]) => {
    expect(
      labelledOutcome(mixed(distinct, atLeastTwenty(distinct, extra), seed))
    ).toEqual(LABELLED_REFUSAL);
  }
);

it.prop(
  "a labelled value below 3.5 bits of entropy, or shorter than 20 chars, passes",
  [between(2, 11), between(12, 19), Extra, Seed],
  ([low, short, extra, seed]) => {
    expect(
      labelledOutcome(mixed(low, atLeastTwenty(low, extra), seed))
    ).toEqual(GuardOutcomes.Clean());
    expect(labelledOutcome(mixed(short, 1, seed))).toEqual(
      GuardOutcomes.Clean()
    );
  }
);

it.prop(
  "a high-entropy labelled value with no digit, or with no letter, passes",
  [between(12, 40), between(12, 17), Extra, Seed],
  ([letters, symbols, extra, seed]) => {
    expect(
      labelledOutcome(
        evenly(LETTERS_ONLY, letters, atLeastTwenty(letters, extra), seed)
      )
    ).toEqual(GuardOutcomes.Clean());
    expect(
      labelledOutcome(
        evenly(NO_LETTER, symbols, atLeastTwenty(symbols, extra), seed)
      )
    ).toEqual(GuardOutcomes.Clean());
  }
);

const placements: Record<
  SecretFieldValue,
  (text: string, attachment: string) => OutboundText
> = {
  attachment: (text, attachment) => ({
    attachments: [
      { content: "notes", name: "readme" },
      { content: text, name: attachment },
    ],
    body: "see attached",
  }),
  body: (text) => ({ body: text, summary: "status" }),
  record: (text) => ({
    record: { $type: "sh.mschf.agentgraph.note", items: [{ text }] },
  }),
  summary: (text) => ({ body: "details inside", summary: text }),
};

const placed = (field: SecretFieldValue, text: string, attachment: string) =>
  placements[field](text, attachment);

const embed = (
  kind: SecretKindValue,
  seed: number,
  before: string,
  after: string
) => {
  const secret = secretOf(kind, seed);

  return { secret, text: `${before} ${secret} ${after}` };
};

it.prop(
  "a detector's pattern in any field is refused, sealed or not, naming the field and kind but never the value",
  [SecretKind, Seed, SecretField, Filler, Filler, Encrypt],
  ([kind, seed, field, before, after, encrypt]) => {
    const { secret, text } = embed(kind, seed, before, after);

    const found =
      field === "attachment"
        ? { attachment: `${before}.txt`, field, kind }
        : { field, kind };

    expect(
      guardOutbound({ ...placed(field, text, `${before}.txt`), encrypt })
    ).toEqual(GuardOutcomes.Refused({ found }));
    expect(
      secretRefusalPrompt({ found, override: "--allow-secret" })
    ).not.toContain(secret);
  }
);

it.prop(
  "each detector alone catches its pattern: removing it lets the pattern through",
  [SecretKind, Seed, Filler, Filler],
  ([kind, seed, before, after]) => {
    const fields = outboundFields({
      body: embed(kind, seed, before, after).text,
    });

    const without = DETECTORS.filter((detector) => detector.kind !== kind);

    expect(Option.map(scan(DETECTORS, fields), (found) => found.kind)).toEqual(
      Option.some(kind)
    );
    expect(scan(without, fields)).toEqual(Option.none());
  }
);

it.prop(
  "benign fleet content passes in every field: DIDs, shas, hashes, JWK public coordinates, run ids, URLs, receipts and secret references",
  [Benign, SecretField, Encrypt],
  ([sample, field, encrypt]) => {
    expect(
      guardOutbound({
        ...placed(field, benignText(sample), "receipt.md"),
        encrypt,
      })
    ).toEqual(GuardOutcomes.Clean());
  }
);

it.prop(
  "the override passes a secret only when the call is explicitly encrypted",
  [Schema.Option(SecretKind), Seed, SecretField, Filler, Encrypt],
  ([kind, seed, field, filler, encrypt]) => {
    const text = Option.match(kind, {
      onNone: () => filler,
      onSome: (value) => embed(value, seed, filler, filler).text,
    });

    const outcome = guardOutbound({
      ...placed(field, text, "key.pem"),
      allowSecret: true,
      encrypt,
    });

    expect(outcome).toEqual(
      encrypt === true
        ? Option.match(findSecret(placed(field, text, "key.pem")), {
            onNone: () => GuardOutcomes.Clean(),
            onSome: (found) => GuardOutcomes.Overridden({ found }),
          })
        : GuardOutcomes.OverrideNeedsEncrypt()
    );
    expect(Option.isSome(findSecret(placed(field, text, "key.pem")))).toBe(
      Option.isSome(kind)
    );
  }
);

const captured = <A, E>(effect: Effect.Effect<A, E>) => {
  const lines: string[] = [];

  const capture = Logger.layer([
    Logger.make(({ fiber, message }) => {
      lines.push(
        JSON.stringify({
          annotations: fiber.getRef(References.CurrentLogAnnotations),
          message,
        })
      );
    }),
  ]);

  return effect.pipe(
    Effect.result,
    Effect.map((result) => ({ lines, result })),
    Effect.provide(capture)
  );
};

it.effect.prop(
  "the client send path refuses with a typed NotDelivered and logs an override without the value",
  [SecretKind, Seed, Schema.Literals(["ask", "reply", "send"]), Schema.Boolean],
  ([kind, seed, action, inSummary]) =>
    Effect.gen(function* clientGuard() {
      const secret = secretOf(kind, seed);
      const body = inSummary ? "see summary" : `note ${secret} end`;
      const summary = inSummary ? `note ${secret} end` : "status";

      const refused = yield* captured(
        guardSecret(action, "alice", body, { encrypt: true, summary })
      );

      expect(refused.result).toMatchObject({
        failure: {
          code: "SecretInMessage",
          secret: { field: inSummary ? "summary" : "body", kind },
        },
      });
      expect(JSON.stringify(refused.result)).not.toContain(secret);

      const unsealed = yield* captured(
        guardSecret(action, "alice", body, { allowSecret: true, summary })
      );

      expect(unsealed.result).toMatchObject({
        failure: { code: "SecretOverrideUnsealed" },
      });

      const allowed = yield* captured(
        guardSecret(action, "alice", body, {
          allowSecret: true,
          encrypt: true,
          summary,
        })
      );

      expect(allowed.result._tag).toBe("Success");
      expect(allowed.lines).toHaveLength(1);
      expect(allowed.lines[0]).toContain(kind);
      expect(allowed.lines[0]).not.toContain(secret);
    })
);
