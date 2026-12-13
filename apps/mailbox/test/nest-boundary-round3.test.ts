import { it } from "@effect/vitest";
import {
  Effect,
  FileSystem,
  Match,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { expect } from "vitest";

import {
  billingBody,
  billingSummary,
} from "../../../stacks/nest/billing-relay.ts";
import {
  protocolErrorCode,
  ProofHttpFailure,
} from "../../../stacks/nest/restore-drill-proof-http.ts";
import { readShippedSha } from "../../../stacks/nest/runner-drift.ts";
import { parseSeal, sealedSendFlags } from "../../../stacks/nest/seal.ts";
import { repositoryEnvironment } from "../../../stacks/nest/ship-judge.ts";
import { boundedOutput } from "../../../stacks/nest/ship-process.ts";
import { dropRetiredKeys } from "../../../stacks/nest/stage-config.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const sample = integer(1, 1000);

const actor = (n: number) => `fixture-${n}`;

const argv = (n: number) => [
  "--as",
  actor(n),
  "--to",
  `row-${n}`,
  "--body",
  `body ${n}`,
];

const encode = new TextEncoder();

it.prop(
  "seal metadata never treats unformatted ids as thread or reply references",
  [sample, Schema.Literals(["--thread", "--reply-to"])],
  ([n, flag]) => {
    expect(
      Result.isFailure(parseSeal([...argv(n), flag, `not-a-tid-${n}`]))
    ).toBe(true);
  }
);

it.prop(
  "a sealed submit must read its envelope from stdin, even with a valid identity",
  [sample],
  ([n]) => {
    expect(
      sealedSendFlags(["--as", actor(n), "--sealed", `fixture-${n}.json`])
    ).toEqual(Result.fail("--sealed must be - (stdin)"));
  }
);

it.prop(
  "sealed submission cannot change the recipient, body, or reply metadata of its envelope",
  [sample, Schema.Literals(["--to", "--body", "--reply-to", "--summary"])],
  ([n, flag]) => {
    expect(
      Result.isFailure(
        sealedSendFlags([
          "--as",
          actor(n),
          "--sealed",
          "-",
          flag,
          `fixture-${n}`,
        ])
      )
    ).toBe(true);
  }
);

it.prop(
  "a repeated encryption switch cannot be collapsed to one in a sealed submission",
  [sample],
  ([n]) => {
    const flags = ["--as", actor(n), "--sealed", "-", "--encrypt"];
    expect(sealedSendFlags(flags)).toEqual(Result.succeed(actor(n)));
    expect(sealedSendFlags(["--encrypt", ...flags])).toEqual(
      Result.fail("Repeated --encrypt")
    );
  }
);

it.prop(
  "different explicit identity flags cannot make sealed submission choose the last identity",
  [sample, sample],
  ([n, other]) => {
    expect(
      Result.isFailure(
        sealedSendFlags([
          "--as",
          actor(n),
          "--sealed",
          "-",
          "--as",
          actor(n + other),
        ])
      )
    ).toBe(true);
  }
);

it.prop(
  "billing selects the highest-precedence supplied alert name",
  [sample, Schema.Literals(["name", "alert_name", "policy_name"])],
  ([n, field]) => {
    const policy_name = `policy-${n}`;
    const alert_name = `alert-${n}`;
    const name = `name-${n}`;
    const policy = { policy_name };
    const aliases = { ...policy, alert_name };

    const payload = Match.value(field).pipe(
      Match.when("name", () => ({ ...aliases, name })),
      Match.when("alert_name", () => aliases),
      Match.orElse(() => policy)
    );

    expect(billingSummary(payload)).toBe(
      `billing: ${{ alert_name, name, policy_name }[field]}`
    );
  }
);

it.prop(
  "billing summary includes literal numeric readings, not string or nested readings",
  [sample, sample],
  ([total, cost]) => {
    const payload = {
      cost,
      informational: String(cost),
      name: "fixture",
      nested: { actual: cost },
      ready: true,
      total,
    };

    expect(billingSummary(payload)).toBe(
      `billing: fixture cost=${cost} total=${total}`
    );
  }
);

it.prop(
  "billing preview flattens whitespace before cutting its single-line budget",
  [sample, integer(240, 600)],
  ([n, width]) => {
    const summary = billingSummary({
      name: `test ${n}\n  ${"x".repeat(width)}`,
    });

    expect(summary).toHaveLength(240);
    expect(summary).toMatch(/^billing: test \d+ x+$/u);
  }
);

it.prop(
  "an unbounded billing payload is truncated to the 24,000-character receipt budget",
  [integer(24_000, 25_000)],
  ([length]) => {
    const payload = { detail: "x".repeat(length) };
    const preview = billingBody(payload);
    expect(preview).toHaveLength(24_000);
    expect(preview).toMatch(/^\{\n {2}"detail": "x+$/u);
  }
);

it.prop(
  "git evidence drops inherited GIT variables without dropping lookalikes or ordinary values",
  [sample],
  ([n]) => {
    const environment = {
      GITHUB_ENV: `fixture environment ${n}`,
      ...Object.fromEntries([
        ["GIT_DIR", "/elsewhere"],
        [`GIT_FIXTURE_${n}`, `isolated-${n}`],
        [`MY_GIT_${n}`, `retained-${n}`],
      ]),
    };

    expect(repositoryEnvironment(environment)).toEqual({
      [`MY_GIT_${n}`]: `retained-${n}`,
      GITHUB_ENV: `fixture environment ${n}`,
    });
  }
);

it.prop(
  "stage migration removes retired keys only at the owning paths and records each removed key once",
  [sample, sample, sample],
  ([n, port, sessions]) => {
    const original = {
      alarm: { sources: { doctor: port, quarantine: n } },
      comms: { local: { port, sessions } },
      sessions,
      ship: { restart: { minIntervalHours: n, neighbor: n } },
    };

    const first = dropRetiredKeys(original);
    expect(first).toEqual({
      retired: [
        "ship.restart.minIntervalHours",
        "comms",
        "alarm.sources.quarantine",
      ],
      value: {
        alarm: { sources: { doctor: port } },
        sessions,
        ship: { restart: { neighbor: n } },
      },
    });
    expect(dropRetiredKeys(first.value)).toEqual({
      retired: [],
      value: first.value,
    });
    expect(original.comms.local.sessions).toBe(sessions);
    expect(original.alarm.sources.quarantine).toBe(n);
  }
);

it.prop(
  "a malformed non-object ancestor is left for the stage schema, not rewritten as an empty section",
  [sample, Schema.Literals(["alarm", "ship"])],
  ([n, key]) => {
    const document = { [key]: [n, null] };
    const result = dropRetiredKeys(document);
    expect(result.value).toBe(document);
    expect(result.retired).toEqual([]);
  }
);

it.prop(
  "restore proof refuses an arbitrary upstream error code rather than forwarding it",
  [
    sample,
    Schema.Literals(["NameNotFound", "LeaseNotFound", "RateLimitExceeded"]),
  ],
  ([n, safe]) => {
    expect(protocolErrorCode(safe)).toBe(safe);
    expect(protocolErrorCode(`${safe}-${n}`)).toBeUndefined();
  }
);

it.prop(
  "restore proof recognizes only legal HTTP status bounds",
  [integer(1, 200)],
  ([over]) => {
    expect(Option.isSome(ProofHttpFailure.makeOption({ status: 100 }))).toBe(
      true
    );
    expect(Option.isSome(ProofHttpFailure.makeOption({ status: 599 }))).toBe(
      true
    );
    expect(
      Option.isNone(ProofHttpFailure.makeOption({ status: 100 - over }))
    ).toBe(true);
    expect(
      Option.isNone(ProofHttpFailure.makeOption({ status: 599 + over }))
    ).toBe(true);
  }
);

it.effect.prop(
  "read-only evidence decodes across a UTF-8 split at the exact byte budget",
  [sample, Schema.Literals(["é", "€", "🐀"])],
  ([n, scalar]) =>
    Effect.gen(function* splitText() {
      const text = `${n}${scalar}`;
      const bytes = encode.encode(text);
      const chunks = Stream.make(bytes.slice(0, -1), bytes.slice(-1));
      expect(yield* boundedOutput(chunks, bytes.length)).toBe(text);
    })
);

it.effect.prop(
  "read-only evidence refuses malformed UTF-8 rather than replacing it in deploy proof",
  [sample],
  ([n]) =>
    Effect.gen(function* invalidEvidence() {
      const prefix = encode.encode(`fixture ${n}`);
      const chunks = Stream.make(prefix, Uint8Array.of(0xc2));

      const error = yield* boundedOutput(chunks, prefix.length + 1).pipe(
        Effect.flip
      );

      expect(error.reason).toBe("Read-only evidence is not UTF-8");
    })
);

it.effect.prop(
  "read-only evidence refuses a later chunk that takes it one byte beyond its budget",
  [sample],
  ([n]) =>
    Effect.gen(function* overflow() {
      const chunks = Stream.make(
        encode.encode("a".repeat(n)),
        Uint8Array.of(0x61)
      );

      const error = yield* boundedOutput(chunks, n).pipe(Effect.flip);
      expect(error.reason).toBe("Read-only evidence exceeded its byte limit");
    })
);

it.effect.prop(
  "read-only evidence preserves a BOM rather than silently normalizing the recorded bytes",
  [sample],
  ([n]) =>
    Effect.gen(function* byteOrderMark() {
      const text = `\uFEFFfixture-${n}`;
      const bytes = encode.encode(text);
      expect(yield* boundedOutput(Stream.make(bytes), bytes.length)).toBe(text);
    })
);

const checkpoint = "/fixture/ship-checkpoint.json";

const checkpointFs = (value: string) =>
  FileSystem.makeNoop({
    exists: () => Effect.succeed(true),
    readFileString: () => Effect.succeed(value),
  });

it.effect.prop(
  "ship drift reads the last successful candidate even when another candidate failed or was deferred",
  [integer(1, 15)],
  ([n]) =>
    Effect.gen(function* evidenceSha() {
      const successful = n.toString(16).repeat(40);

      const input = JSON.stringify({
        deferred: "a".repeat(40),
        failed: "b".repeat(40),
        successful,
      });

      expect(
        yield* readShippedSha(checkpoint).pipe(
          Effect.provideService(FileSystem.FileSystem, checkpointFs(input))
        )
      ).toEqual(Option.some(successful));
    })
);

it.effect.prop(
  "an invalid checkpoint cannot furnish a last-successful SHA based on another field",
  [sample, Schema.Boolean],
  ([n, invalidSha]) =>
    Effect.gen(function* brokenCheckpoint() {
      const input = invalidSha
        ? JSON.stringify({ failed: "b".repeat(40), successful: `bad-${n}` })
        : `malformed-${n}`;

      expect(
        yield* readShippedSha(checkpoint).pipe(
          Effect.provideService(FileSystem.FileSystem, checkpointFs(input))
        )
      ).toEqual(Option.none());
    })
);
