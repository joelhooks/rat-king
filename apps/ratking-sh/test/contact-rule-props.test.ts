import { it } from "@effect/vitest";
import { TrustAuthority, TrustResult } from "@rat-king/lexicon/trust";
import { signatures } from "@rat-king/lexicon/webcrypto";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import * as Base64Url from "effect/encoding/Base64Url";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { authorityFrom, Directory } from "../src/authority.ts";
import { presentedCredential } from "../src/credential.ts";
import { contactPolicy, PublicDesk } from "../src/policy.ts";
import { handleContact, StoredSession } from "../src/session.ts";
import type { StoredSessionValue } from "../src/session.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: 1 }));

const desk = "lobby";

const stranger = TrustResult.make({
  fingerprint: null,
  handle: null,
  invite: null,
  subject: null,
  tier: 0,
});

const stored = (createdAt: number, which = desk): StoredSessionValue =>
  StoredSession.make({
    createdAt,
    desk: which,
    initialize: "{}",
    phase: "active",
    policy: contactPolicy(which, stranger, createdAt),
  });

const request = (method: string, headers?: Headers) =>
  new Request("https://contact.example.invalid/mcp", {
    headers: headers ?? new Headers(),
    method,
  });

const verifier = Layer.merge(signatures, authorityFrom());

const noWrite = (session?: StoredSessionValue) => ({
  load: Effect.succeed(session),
  save: () => Effect.die("Unexpected session write"),
});

const contact = (method: string, session?: StoredSessionValue) =>
  handleContact(
    request(method),
    "{}",
    "example-session",
    desk,
    noWrite(session)
  ).pipe(Effect.provide(verifier));

const readCredential = (value: string) =>
  presentedCredential(request("GET", new Headers({ authorization: value })));

const decodeSession = Schema.decodeUnknownOption(StoredSession);

const attestation = (i: number) => ({
  atprotoHandle: `name-${i}.example.invalid`,
  fingerprint: i.toString(16).padStart(64, "0"),
  handle: `worker-${i}`,
  keyId: `key-${i}`,
  subject: `did:web:host-${i}.example.invalid`,
  tier: 2 as const,
});

const snapshot = (at: number, i: number) =>
  Directory.make({
    expiresAt: DateTime.makeUnsafe(at),
    identities: [attestation(i), attestation(i + 1)],
    issuers: [],
    revocations: [],
  });

it.prop(
  "public desk aliases may reach 64 characters but not 65",
  [Schema.Literals(["a", "x", "0"])],
  ([first]) => {
    const name = first + "-".repeat(63);
    expect(Schema.is(PublicDesk)(name)).toBe(true);
    expect(Schema.is(PublicDesk)(`${name}x`)).toBe(false);
  }
);

it.prop("desk aliases do not accept qualified names", [n], ([i]) => {
  expect(Schema.is(PublicDesk)(`project/desk-${i}`)).toBe(false);
});

it.prop(
  "an undated invite does not confer tier-three invite scope",
  [n],
  ([at]) => {
    const trust = TrustResult.make({
      ...stranger,
      invite: {
        allowFleetOutbound: true,
        expiresAt: "not-a-date",
        fingerprint: "b".repeat(64),
        namespace: "ext/demo/",
        ratePerMinute: 8,
        recipients: [desk],
        tier: 3,
      },
      tier: 3,
    });

    expect(contactPolicy(desk, trust, at)).toMatchObject({
      fleetOutboundNeedsApproval: true,
      namespace: null,
      recipients: [],
      tier: 0,
    });
  }
);

it.prop(
  "persisted contact policy can never decode with mail enabled",
  [n],
  ([at]) => {
    const session = stored(at);
    expect(
      decodeSession({
        ...session,
        policy: { ...session.policy, mailEnabled: true },
      })._tag
    ).toBe("None");
  }
);

it.prop(
  "unopened is a runtime state, not a valid stored session phase",
  [n],
  ([at]) => {
    expect(decodeSession({ ...stored(at), phase: "unopened" })._tag).toBe(
      "None"
    );
  }
);

it.prop(
  "persisted session creation time cannot be non-finite",
  [n, Schema.Boolean],
  ([at, positive]) => {
    expect(
      decodeSession({
        ...stored(at),
        createdAt: positive ? Infinity : -Infinity,
      })._tag
    ).toBe("None");
  }
);

it.prop(
  "legacy initialization stays serialized as text, not embedded as structured JSON",
  [n],
  ([at]) => {
    expect(decodeSession({ ...stored(at), initialize: { id: at } })._tag).toBe(
      "None"
    );
  }
);

it.effect.prop(
  "a restored session cannot be used under a different public desk",
  [n],
  ([at]) =>
    Effect.gen(function* boundDesk() {
      yield* TestClock.setTime(at + 1);
      const response = yield* contact("GET", stored(at, `other-${at}`));
      expect(response.status).toBe(404);
      expect(response.headers.has("allow")).toBe(false);
    })
);

it.effect.prop(
  "unsupported verbs on still-current sessions expose only POST and DELETE",
  [n, Schema.Literals(["GET", "PUT", "PATCH", "OPTIONS"])],
  ([at, method]) =>
    Effect.gen(function* verbs() {
      yield* TestClock.setTime(at + 1);
      const response = yield* contact(method, stored(at));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, DELETE");
    })
);

it.effect.prop(
  "unknown session errors are not cacheable",
  [n, Schema.Literals(["POST", "DELETE"])],
  ([at, method]) =>
    Effect.gen(function* privateMissing() {
      yield* TestClock.setTime(at);
      expect((yield* contact(method)).headers.get("cache-control")).toBe(
        "no-store"
      );
    })
);

it.effect.prop(
  "no authorization header produces anonymous contact rather than a credential",
  [n],
  ([id]) =>
    Effect.gen(function* anonymous() {
      const result = yield* presentedCredential(
        request("GET", new Headers({ "x-example": String(id) }))
      );

      expect(Option.isNone(result)).toBe(true);
    })
);

it.effect.prop(
  "non-bearer schemes are refused before interpreting the payload",
  [n, Schema.Literals(["Basic", "Token", "Digest"])],
  ([i, scheme]) =>
    Effect.gen(function* wrongScheme() {
      const failure = yield* readCredential(`${scheme} example-${i}`).pipe(
        Effect.flip
      );

      expect(failure.reason).toBe("Invalid bearer credential");
    })
);

it.effect.prop(
  "a decodable JSON array is not a contact credential",
  [n],
  ([i]) =>
    Effect.gen(function* arrayCredential() {
      const failure = yield* readCredential(
        `Bearer ${Base64Url.encode(JSON.stringify([i]))}`
      ).pipe(Effect.flip);

      expect(failure.reason).toBe("Invalid bearer credential");
    })
);

it.effect.prop(
  "fresh trust directories return only the exact requested attestation key",
  [n],
  ([i]) =>
    Effect.gen(function* keyLookup() {
      yield* TestClock.setTime(i);

      const authority = yield* TrustAuthority.pipe(
        Effect.provide(authorityFrom(snapshot(i + 1, i)))
      );

      expect(yield* authority.identity(`key-${i + 1}`)).toEqual(
        attestation(i + 1)
      );
      expect(yield* authority.identity(`key-${i + 2}`)).toBeUndefined();
    })
);

it.effect.prop(
  "the directory loses authority at the exact snapshot deadline",
  [n],
  ([i]) =>
    Effect.gen(function* staleSnapshot() {
      yield* TestClock.setTime(i);

      const authority = yield* TrustAuthority.pipe(
        Effect.provide(authorityFrom(snapshot(i, i)))
      );

      const result = yield* authority.identity(`key-${i}`).pipe(Effect.result);
      expect(result).toMatchObject({
        failure: { reason: "Trust authority is unavailable or stale" },
      });
    })
);

it.prop(
  "directory decoding does not let an attestation assign invite tier",
  [n],
  ([at]) => {
    expect(
      Schema.decodeUnknownOption(Directory)({
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
        identities: [{ ...attestation(at), tier: 3 }],
        issuers: [],
        revocations: [],
      })._tag
    ).toBe("None");
  }
);
