import { Schema } from "effect";

import type { SecretKindValue } from "../src/secret-guard.ts";

const DIGITS = "0123456789";

const ALNUM = `${DIGITS}abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`;

const B64URL = `${ALNUM}-_`;

const UPPER = `${DIGITS}ABCDEFGHIJKLMNOPQRSTUVWXYZ`;

const B64 = `${ALNUM}+/`;

const HEX = `${DIGITS}abcdef`;

const spread = (alphabet: string, seed: number, length: number) =>
  Array.from(
    { length },
    (_, index) => alphabet[(seed + index * 7) % alphabet.length] ?? ""
  ).join("");

const glue = (...parts: readonly string[]) => parts.join("");

const pick = <A>(items: readonly [A, ...A[]], seed: number): A =>
  items[seed % items.length] ?? items[0];

const dashes = "-".repeat(5);

const armor = (label: string, seed: number) =>
  `${dashes}BEGIN ${label}${dashes}\n${spread(B64, seed, 64)}\n${spread(B64, seed + 9, 40)}\n${dashes}END ${label}${dashes}`;

export const Seed = Schema.Int.check(
  Schema.isBetween({ maximum: 1_000_000, minimum: 0 })
);

const builders: Record<SecretKindValue, (seed: number) => string> = {
  "aws-access-key": (seed) =>
    glue(pick(["AK", "AS"], seed), "IA", spread(UPPER, seed, 16)),
  "github-token": (seed) =>
    seed % 2 === 0
      ? glue(
          "gh",
          pick(["p", "o", "u", "s", "r"], seed),
          "_",
          spread(ALNUM, seed, 36)
        )
      : glue("git", "hub_", "pat_", spread(ALNUM, seed, 82)),
  "jwk-private-key": (seed) =>
    JSON.stringify(
      seed % 2 === 0
        ? {
            crv: "Ed25519",
            d: spread(B64URL, seed + 5, 43),
            kty: "OKP",
            x: spread(B64URL, seed, 43),
          }
        : {
            crv: "P-256",
            d: spread(B64URL, seed + 5, 43),
            kty: "EC",
            x: spread(B64URL, seed, 43),
            y: spread(B64URL, seed + 11, 43),
          }
    ),
  "labelled-secret": (seed) =>
    glue(
      pick(
        [
          "token=",
          "password: ",
          "API_KEY=",
          glue('"client', '_secret": "'),
          glue("GITHUB_", "TOKEN="),
          "secret: ",
        ],
        seed
      ),
      spread(ALNUM, seed, 32)
    ),
  "openai-style-key": (seed) =>
    pick(
      [
        glue("s", "k-", spread(ALNUM, seed, 48)),
        glue("s", "k-pr", "oj-", spread(B64URL, seed, 64)),
        glue("s", "k-an", "t-api03-", spread(B64URL, seed, 80)),
        glue("s", "k-an", "t-oat01-", spread(B64URL, seed, 86)),
        glue("s", "k-o", "r-v1-", spread(HEX, seed, 64)),
      ],
      seed
    ),
  "openssh-private-key": (seed) =>
    armor(glue("OPEN", "SSH PRIVATE ", "KEY"), seed),
  "pem-private-key": (seed) =>
    armor(
      glue(
        pick(["RSA ", "EC ", "", "ENCRYPTED ", "PGP ", "DSA "], seed),
        "PRIVATE ",
        "KEY",
        seed % 6 === 4 ? " BLOCK" : ""
      ),
      seed
    ),
  "slack-token": (seed) =>
    glue(
      "xo",
      pick(["xb", "xp", "xa"], seed),
      "-",
      spread(DIGITS, seed, 10),
      "-",
      spread(DIGITS, seed + 3, 12),
      "-",
      spread(ALNUM, seed, 24)
    ),
  "slack-webhook": (seed) =>
    glue(
      "https://hoo",
      "ks.slack.com/services/T",
      spread(UPPER, seed, 9),
      "/B",
      spread(UPPER, seed + 3, 9),
      "/",
      spread(ALNUM, seed, 24)
    ),
  "stripe-live-key": (seed) =>
    glue(pick(["s", "r"], seed), "k_li", "ve_", spread(ALNUM, seed, 24)),
};

export const secretOf = (kind: SecretKindValue, seed: number) =>
  builders[kind](seed);

export const Filler = Schema.String.check(
  Schema.isPattern(/^[a-z]{1,8}(?: [a-z]{1,8}){0,4}$/u)
);

const hex = (length: number) =>
  Schema.String.check(
    Schema.isPattern(new RegExp(`^[0-9a-f]{${length}}$`, "u"))
  );

const matching = (source: string) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${source}$`, "u")));

export const SecretReference = Schema.Literals([
  "secret: example-desk:tracker-api-key",
  "token=$CI_PUSH_CREDENTIAL",
  "password: <redacted>",
  "env DEPLOY_PW=example-host::deploy-login",
  "api_key: op://example-vault/tracker/credential",
  "sc fetch example_payments_key",
  "password=$(sc fetch deploy-login)",
]);

const INTERLEAVED = "0g1h2i3j4k5l6m7n8o9pqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

export const LETTERS_ONLY = "ghijklmnopqrstuvwxyzGHIJKLMNOPQRSTUVWXYZ";

export const NO_LETTER = "0123456789+/=_.~-";

export const evenly = (
  alphabet: string,
  distinct: number,
  repeats: number,
  seed: number
) =>
  Array.from(
    { length: distinct * repeats },
    (_, index) => alphabet[(index + seed) % distinct] ?? ""
  ).join("");

export const mixed = (distinct: number, repeats: number, seed: number) =>
  evenly(INTERLEAVED, distinct, repeats, seed);

export const labelled = (value: string) => `token=${value}`;

const armorText = (label: string, body: string) =>
  `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}`;

const cursorOf = (seq: number, after: string) =>
  Buffer.from(JSON.stringify({ after, seq })).toString("base64url");

export const Benign = Schema.Struct({
  base58: matching("z6Mk[1-9A-HJ-NP-Za-km-z]{44}"),
  body: matching("[A-Za-z0-9+/]{64}"),
  commit: hex(40),
  ecX: matching("[A-Za-z0-9_-]{43}"),
  ecY: matching("[A-Za-z0-9_-]{43}"),
  okpX: matching("[A-Za-z0-9_-]{43}"),
  plc: matching("[a-z2-7]{24}"),
  reference: SecretReference,
  run: matching("[a-z]{3,10}-[a-z]{1,8}-[0-9]{1,3}"),
  seq: Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 0 })),
  sha256: hex(64),
  short: hex(12),
  url: matching("https://[a-z]{3,10}\\.example\\.invalid/[a-z0-9/-]{0,30}"),
  uuid: matching(
    "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
  ),
});

export type BenignValue = typeof Benign.Type;

export const benignText = (sample: BenignValue) =>
  [
    `Packet from did:plc:${sample.plc} signed by did:key:${sample.base58}.`,
    `commit ${sample.commit} (${sample.short}) sha256:${sample.sha256}`,
    `run ${sample.run} id ${sample.uuid} seq ${sample.seq}`,
    `public key ${JSON.stringify({ crv: "Ed25519", kty: "OKP", x: sample.okpX })}`,
    `ec ${JSON.stringify({ crv: "P-256", kty: "EC", x: sample.ecX, y: sample.ecY })}`,
    `receipt ${sample.url}`,
    `use ${sample.reference} instead of the value`,
    `token=${sample.commit} ${glue("lease_", "token")}: ${sample.uuid}`,
    `{"${glue("page_", "token")}":"${cursorOf(sample.seq, sample.short)}","run_id":"${sample.uuid}"}`,
    `run_id=${sample.uuid} ${glue("resume_", "token")}=did:plc:${sample.plc}`,
    `a key file starts ${dashes}BEGIN ${glue("OPEN", "SSH PRIVATE ", "KEY")}${dashes} and the brief quotes ${dashes}BEGIN RSA ${glue("PRIVATE ", "KEY")}${dashes} too`,
    armorText(glue("OPEN", "SSH PRIVATE ", "KEY"), "..."),
    `notebooks: sk-learn-${sample.run}-tutorial-notes, ${glue("sk-", "LearningRoadmapOverviewNotes")} and sk-Q3Roadmap2027`,
    armorText("PUBLIC KEY", sample.body),
    armorText("CERTIFICATE", `${sample.body}\n${sample.body}`),
  ].join("\n");
