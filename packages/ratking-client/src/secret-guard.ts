import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { literalPrompt } from "./prompt.ts";
import type { PromptInput } from "./prompt.ts";

export const SecretKind = Schema.Literals([
  "openssh-private-key",
  "pem-private-key",
  "jwk-private-key",
  "openai-style-key",
  "github-token",
  "slack-token",
  "slack-webhook",
  "aws-access-key",
  "stripe-live-key",
  "labelled-secret",
]);

export type SecretKindValue = typeof SecretKind.Type;

export const SecretField = Schema.Literals([
  "body",
  "summary",
  "record",
  "attachment",
]);

export type SecretFieldValue = typeof SecretField.Type;

export const SecretFound = Schema.Struct({
  attachment: Schema.optionalKey(Schema.String),
  field: SecretField,
  kind: SecretKind,
});

export type SecretFoundValue = typeof SecretFound.Type;

export interface Detector {
  readonly kind: SecretKindValue;
  readonly matches: (text: string) => boolean;
}

export interface ScannedField {
  readonly attachment?: string;
  readonly field: SecretFieldValue;
  readonly text: string;
}

export interface OutboundText {
  readonly attachments?: readonly {
    readonly content: string;
    readonly name: string;
  }[];
  readonly body?: string | undefined;
  readonly record?: Schema.Json | undefined;
  readonly summary?: string | undefined;
}

export interface GuardInput extends OutboundText {
  readonly allowSecret?: boolean | undefined;
  readonly encrypt?: boolean | undefined;
}

export type GuardOutcome = Data.TaggedEnum<{
  // oxlint-disable-next-line typescript/no-generated-empty-object-type -- Effect TaggedEnum requires an intentionally empty payload for this tag-only variant.
  Clean: Record<never, never>;
  // oxlint-disable-next-line typescript/no-generated-empty-object-type -- Effect TaggedEnum requires an intentionally empty payload for this tag-only variant.
  OverrideNeedsEncrypt: Record<never, never>;
  Overridden: { readonly found: SecretFoundValue };
  Refused: { readonly found: SecretFoundValue };
}>;

export const GuardOutcomes = Data.taggedEnum<GuardOutcome>();

const LEFT = String.raw`(?<![A-Za-z0-9_-])`;

const RIGHT = String.raw`(?![A-Za-z0-9_-])`;

const KEY_BODY = String.raw`\s+(?:[A-Za-z-]+:[^\n]*\n)*\s*(?:[A-Za-z0-9+/=]\s*){64,}`;

const pattern = (kind: SecretKindValue, source: RegExp): Detector => ({
  kind,
  matches: (text) => source.test(text),
});

const LABEL_VALUE =
  /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9]*[_-])?(?:token|password|passwd|passphrase|secret|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?(?<value>[A-Za-z0-9+/=_.~-]+)/giu;

const IDENTIFIER_FORMS: readonly RegExp[] = [
  /^[0-9a-f]+$/iu,
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu,
  /^eyJ[A-Za-z0-9_-]+={0,2}$/u,
];

export const identifierLike = (value: string) =>
  IDENTIFIER_FORMS.some((form) => form.test(value));

const shannon = (value: string) => {
  const counts = new Map<string, number>();

  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }

  let bits = 0;

  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }

  return bits;
};

export const ENTROPY_FLOOR = 3.5;

export const highEntropy = (value: string) =>
  value.length >= 20 &&
  /[0-9]/u.test(value) &&
  /[A-Za-z]/u.test(value) &&
  shannon(value) >= ENTROPY_FLOOR;

const labelled = (text: string) =>
  Arr.some([...text.matchAll(LABEL_VALUE)], (found) => {
    const value = found.groups?.value ?? "";

    return highEntropy(value) && !identifierLike(value);
  });

const SK_KEY = new RegExp(
  String.raw`${LEFT}sk-(?<tail>[A-Za-z0-9_-]{20,})${RIGHT}`,
  "gu"
);

const SK_PREFIX = /^or-v\d+-(?<rest>[A-Za-z0-9_-]+)$/u;

const mixedCase = (tail: string) =>
  /[a-z]/u.test(tail) && /[A-Z]/u.test(tail) && /[0-9]/u.test(tail);

const skKey = (text: string) =>
  Arr.some([...text.matchAll(SK_KEY)], (found) => {
    const tail = found.groups?.tail ?? "";
    const rest = SK_PREFIX.exec(tail)?.groups?.rest;

    return rest === undefined ? mixedCase(tail) : highEntropy(rest);
  });

const JWK_OBJECT = /\{[^{}]*\}/gu;

const JWK_KTY = /\\?"kty\\?"\s*:/u;

const JWK_D = /\\?"d\\?"\s*:\s*\\?"[A-Za-z0-9_-]{16,}\\?"/u;

const jwkPrivate = (text: string) =>
  Arr.some(
    [...text.matchAll(JWK_OBJECT)],
    ([object]) => JWK_KTY.test(object) && JWK_D.test(object)
  );

const ARMOR = "-".repeat(5);

const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

export const DETECTORS: readonly Detector[] = [
  pattern(
    "openssh-private-key",
    new RegExp(
      String.raw`${ARMOR}BEGIN OPENSSH ${PRIVATE_KEY}${ARMOR}${KEY_BODY}${ARMOR}END OPENSSH ${PRIVATE_KEY}${ARMOR}`,
      "u"
    )
  ),
  pattern(
    "pem-private-key",
    new RegExp(
      String.raw`${ARMOR}BEGIN (?!OPENSSH )(?<label>(?:[A-Z0-9]+ )*${PRIVATE_KEY}(?: BLOCK)?)${ARMOR}${KEY_BODY}${ARMOR}END \k<label>${ARMOR}`,
      "u"
    )
  ),
  { kind: "jwk-private-key", matches: jwkPrivate },
  { kind: "openai-style-key", matches: skKey },
  pattern(
    "github-token",
    new RegExp(
      String.raw`${LEFT}(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})${RIGHT}`,
      "u"
    )
  ),
  pattern(
    "slack-token",
    new RegExp(String.raw`${LEFT}xox[abp]-[0-9]{6,}-[A-Za-z0-9-]{10,}`, "u")
  ),
  pattern(
    "slack-webhook",
    /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/T[A-Z0-9]{6,}\/[A-Za-z0-9/_-]{16,}/u
  ),
  pattern(
    "aws-access-key",
    /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/u
  ),
  pattern(
    "stripe-live-key",
    new RegExp(String.raw`${LEFT}(?:sk|rk)_live_[A-Za-z0-9]{16,}`, "u")
  ),
  { kind: "labelled-secret", matches: labelled },
];

const jsonStrings = (value: Schema.Json): readonly string[] => {
  if (Predicate.isString(value)) {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.flatMap(jsonStrings);
  }

  if (
    Predicate.isNull(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return [];
  }

  return Object.entries(value).flatMap(([key, entry]) => [
    key,
    ...jsonStrings(entry),
  ]);
};

const recordText = (record: Schema.Json) => [
  JSON.stringify(record),
  ...jsonStrings(record),
];

const decodeJsonText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

const JSON_TEXT = /^\s*[[{]/u;

const bodyText = (body: string) =>
  JSON_TEXT.test(body)
    ? Option.match(decodeJsonText(body), {
        onNone: () => [body],
        onSome: (json) => [body, ...jsonStrings(json)],
      })
    : [body];

export const outboundFields = (
  input: OutboundText
): readonly ScannedField[] => [
  ...(input.summary === undefined
    ? []
    : [{ field: "summary" as const, text: input.summary }]),
  ...(input.attachments ?? []).map((item) => ({
    attachment: item.name,
    field: "attachment" as const,
    text: item.content,
  })),
  ...(input.body === undefined
    ? []
    : bodyText(input.body).map((text) => ({ field: "body" as const, text }))),
  ...(input.record === undefined
    ? []
    : recordText(input.record).map((text) => ({
        field: "record" as const,
        text,
      }))),
];

export const scan = (
  detectors: readonly Detector[],
  fields: readonly ScannedField[]
): Option.Option<SecretFoundValue> =>
  Arr.findFirst(fields, (field) =>
    Option.map(
      Arr.findFirst(detectors, (detector) => detector.matches(field.text)),
      ({ kind }): SecretFoundValue =>
        field.attachment === undefined
          ? { field: field.field, kind }
          : { attachment: field.attachment, field: field.field, kind }
    )
  );

export const findSecret = (input: OutboundText) =>
  scan(DETECTORS, outboundFields(input));

export const guardOutbound = (input: GuardInput): GuardOutcome => {
  if (input.allowSecret === true && input.encrypt !== true) {
    return GuardOutcomes.OverrideNeedsEncrypt();
  }

  return Option.match(findSecret(input), {
    onNone: () => GuardOutcomes.Clean(),
    onSome: (found) =>
      input.allowSecret === true
        ? GuardOutcomes.Overridden({ found })
        : GuardOutcomes.Refused({ found }),
  });
};

const KIND_TEXT: Record<SecretKindValue, string> = {
  "aws-access-key": "an AWS access key id",
  "github-token": "a GitHub token",
  "jwk-private-key": "a JWK carrying its private d value",
  "labelled-secret":
    "a high-entropy value labelled as a token, password or secret",
  "openai-style-key": "an sk- API key",
  "openssh-private-key": "an OpenSSH private key block",
  "pem-private-key": "a PEM private key block",
  "slack-token": "a Slack token",
  "slack-webhook": "a Slack webhook URL",
  "stripe-live-key": "a Stripe live key",
};

export const fieldText = (found: SecretFoundValue) =>
  found.attachment === undefined
    ? `the ${found.field}`
    : `attachment ${JSON.stringify(found.attachment)}`;

export const secretWhy = (found: SecretFoundValue) =>
  `${fieldText(found)} holds what looks like ${KIND_TEXT[found.kind]} (${found.kind}). Rat King refused before sealing, so nothing left this machine. Encrypting would not help: the receiver's transcript keeps the plaintext`;

export const secretRefusal = (found: SecretFoundValue) =>
  `SecretInMessage: ${secretWhy(found)}.`;

export const OVERRIDE_NEEDS_ENCRYPT =
  "SecretOverrideUnsealed: the secret override requires encryption. A deliberate secret hand-off must be sealed; signed plaintext is readable by observers.";

export interface SecretRefusalInput {
  readonly found: SecretFoundValue;
  readonly override: string;
}

export const secretRefusalFields = (
  input: SecretRefusalInput
): PromptInput => ({
  accepted:
    "a secret reference, such as its secret-store name or `sc fetch <name>`, that the receiver leases itself",
  debug:
    "remove or redact the value; the refusal never echoes it. Check the summary and attachments too",
  fix: `replace the value with its secret reference and send again. For a deliberate sealed hand-off, resend with ${input.override}`,
  tag: "SecretInMessage",
  why: secretWhy(input.found),
});

export const secretRefusalPrompt = (input: SecretRefusalInput) =>
  literalPrompt(secretRefusalFields(input));
