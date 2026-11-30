import { it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import * as Defs from "../../packages/lexicon/src/defs.ts";
import * as Ack from "../../packages/lexicon/src/mailbox.ack.ts";
import * as Deliver from "../../packages/lexicon/src/mailbox.deliver.ts";
import * as Page from "../../packages/lexicon/src/mailbox.listPage.ts";
import * as Traffic from "../../packages/lexicon/src/mailbox.listTraffic.ts";
import * as Send from "../../packages/lexicon/src/mailbox.send.ts";
import * as Garden from "../../packages/lexicon/src/rulegarden.event.ts";
import * as Lease from "../../packages/lexicon/src/runtime.lease.ts";
import { lexString } from "../../packages/lexicon/src/runtime.ts";
import type {
  LexJson,
  LexJsonMap,
} from "../../packages/lexicon/src/runtime.ts";

const integer = (low: number, high: number) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(low),
    Schema.isLessThanOrEqualTo(high)
  );

const sequence = integer(1, 1024);

const hex = "0123456789abcdef";

const tid = "3mxcx45mn7sex";

const did = (n: number) => `did:web:fixture-${n}.invalid`;

const time = (n: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(1_700_000_000_000 + n * 1000));

const nextTag = (n: number) => `invalid.example.fixture#variant-${n}`;

const receiptEvent = "sh.mschf.ratking.defs#receiptEvent";

const message = (n: number) => ({ messageId: tid, senderDid: did(n) });

const receipt = (n: number) => ({
  message: message(n),
  recipientDid: did(n + 1),
  recordedAt: time(n),
  seq: n,
  state: "accepted",
});

const agree = (n: number) => ({
  $type: "sh.mschf.rulegarden.event",
  at: time(n),
  by: `operator-${n}`,
  findingId: hex.repeat(4),
  kind: "agree",
  text: n % 2 === 0 ? null : `evidence-${n}`,
});

const formatFields = {
  did: "did with spaces",
  tid: "0000000000000",
  time: "2026-01-01",
  uri: "relative/only",
};

const wireCase = <
  S extends Schema.ConstraintCodec<unknown, unknown>,
  W extends LexJsonMap,
>(
  schema: S,
  wire: W,
  required: readonly (keyof W & string)[],
  invalidFormat: Partial<Record<keyof W, string>> = {}
) => ({
  invalidFormat,
  isAccepted: (candidate: LexJsonMap) =>
    Option.isSome(Schema.decodeUnknownOption(schema)(candidate)),
  original: wire,
  required,
  roundTrip: () =>
    Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(wire)),
});

it.effect.prop(
  "listPage adds exact lookup without changing legacy requests or responses",
  [sequence],
  ([n]) =>
    Effect.gen(function* compatibility() {
      const recipientDid = did(n);

      const legacy = [
        ["recipientDid", recipientDid],
        ["beforeSeq", String(n)],
      ] as const;

      const exact = [
        ["recipientDid", recipientDid],
        ["id", tid],
      ] as const;

      for (const entries of [legacy, exact]) {
        const params = yield* Page.decodeParams(entries);

        expect(Object.fromEntries(yield* Page.encodeParams(params))).toEqual(
          Object.fromEntries(entries)
        );
      }

      const legacyResponse = { events: [], latestSeq: n };

      const exactResponse = { ...legacyResponse, matchedId: tid, messages: [] };

      for (const response of [legacyResponse, exactResponse]) {
        const decoded = yield* Schema.decodeEffect(Page.Output)(response);

        expect(yield* Schema.encodeEffect(Page.Output)(decoded)).toEqual(
          response
        );
      }
    })
);

const cases = (n: number, payload: Uint8Array) => {
  const aad = {
    ...message(n),
    expiresAt: time(n),
    recipientDid: did(n + 1),
    recipientKeyId: `${did(n + 1)}#agreement`,
  };

  const envelope = {
    aad,
    ciphertext: { $bytes: Buffer.from(payload).toString("base64") },
    enc: { $bytes: "AQ==" },
    suite: { aeadId: n, kdfId: 1, kemId: 32 },
    version: 1,
  };

  const claim = {
    generation: n,
    leaseId: tid,
    message: message(n),
    recipientDid: did(n + 1),
  };

  const lease = {
    did: did(n),
    expiresAt: time(n),
    generation: n,
    harness: {
      $type: "sh.mschf.ratking.runtime.lease#pi",
      sessionId: `session-${n}`,
    },
    leaseId: tid,
  };

  return {
    aad: wireCase(
      Defs.Aad,
      aad,
      ["messageId", "recipientDid", "recipientKeyId", "senderDid"],
      {
        expiresAt: formatFields.time,
        messageId: formatFields.tid,
        recipientDid: formatFields.did,
        recipientKeyId: formatFields.uri,
        senderDid: formatFields.did,
      }
    ),
    ack: wireCase(
      Ack.Input,
      claim,
      ["generation", "leaseId", "message", "recipientDid"],
      { leaseId: formatFields.tid, recipientDid: formatFields.did }
    ),
    deliver: wireCase(
      Deliver.Input,
      claim,
      ["generation", "leaseId", "message", "recipientDid"],
      { leaseId: formatFields.tid, recipientDid: formatFields.did }
    ),
    envelope: wireCase(Defs.EncryptedEnvelope, envelope, [
      "aad",
      "ciphertext",
      "enc",
      "suite",
      "version",
    ]),
    garden: wireCase(
      Garden.Main,
      agree(n),
      ["$type", "at", "by", "findingId", "kind", "text"],
      { at: formatFields.time }
    ),
    lease: wireCase(
      Lease.Main,
      lease,
      ["did", "expiresAt", "generation", "harness", "leaseId"],
      {
        did: formatFields.did,
        expiresAt: formatFields.time,
        leaseId: formatFields.tid,
      }
    ),
    page: wireCase(
      Page.Output,
      {
        events: [{ $type: receiptEvent, receipt: receipt(n), seq: n }],
        latestSeq: n,
      },
      ["events", "latestSeq"]
    ),
    receipt: wireCase(
      Defs.Receipt,
      receipt(n),
      ["message", "recipientDid", "seq", "state"],
      { recipientDid: formatFields.did, recordedAt: formatFields.time }
    ),
    send: wireCase(
      Send.Input,
      { critical: false, envelope, leaseId: tid, resolvedFrom: `role-${n}` },
      ["envelope"],
      { leaseId: formatFields.tid }
    ),
    traffic: wireCase(Traffic.Output, { cursor: String(n), events: [] }, [
      "cursor",
      "events",
    ]),
  };
};

const octets = Schema.Uint8Array.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
);

it.prop(
  "wire values survive decoding and re-encoding across the contract matrix",
  [sequence, octets],
  ([n, bytes]) => {
    for (const [label, entry] of Object.entries(cases(n, bytes))) {
      expect(entry.roundTrip(), label).toEqual(entry.original);
    }
  }
);

it.prop(
  "removing each required field breaks decoding across the contract matrix",
  [sequence, octets],
  ([n, bytes]) => {
    for (const [label, { isAccepted, original, required }] of Object.entries(
      cases(n, bytes)
    )) {
      for (const field of required) {
        const candidate = Object.fromEntries(
          Object.entries<LexJson>(original).filter(([key]) => key !== field)
        );

        expect(isAccepted(candidate), `${label}.${field}`).toBe(false);
      }
    }
  }
);

it.prop(
  "lexicon formats reject invalid strings at every selected wire boundary",
  [sequence, octets],
  ([n, bytes]) => {
    for (const [
      label,
      { invalidFormat, isAccepted, original },
    ] of Object.entries(cases(n, bytes))) {
      for (const [field, value] of Object.entries(invalidFormat)) {
        expect(
          isAccepted({ ...original, [field]: value }),
          `${label}.${field}`
        ).toBe(false);
      }
    }
  }
);

it.prop(
  "mailbox address fields enforce the same inclusive 128-byte lexString limit",
  [sequence, Schema.Literals(["a", "é", "🐀"])],
  ([n, unit]) => {
    const { receipt: receiptContract, send } = cases(n, Uint8Array.of(n));
    const within = unit.repeat(128 / Buffer.byteLength(unit));

    for (const entry of [receiptContract, send]) {
      expect(
        entry.isAccepted({ ...entry.original, resolvedFrom: within })
      ).toBe(true);
      expect(
        entry.isAccepted({ ...entry.original, resolvedFrom: `${within}x` })
      ).toBe(false);
    }
  }
);

const grapheme = lexString({ maxGraphemes: 1, type: "string" });

it.prop(
  "lexString counts a grapheme cluster independently of code point and UTF-8 length",
  [Schema.Literals(["e\u0301", "👩‍💻", "🇦🇺"]), sequence],
  ([cluster, n]) => {
    const decode = Schema.decodeUnknownOption(grapheme);
    expect(Option.isSome(decode(cluster))).toBe(true);
    expect(Option.isNone(decode(`${cluster}${n}`))).toBe(true);
  }
);

it.prop(
  "a closed rulegarden event cannot impersonate a compatible record with a different type",
  [sequence],
  ([n]) => {
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(Garden.Main)({
          ...agree(n),
          $type: nextTag(n),
        })
      )
    ).toBe(true);
  }
);

it.prop(
  "a known malformed page event cannot escape into the open union's fallback",
  [sequence],
  ([n]) => {
    const decode = Schema.decodeUnknownOption(Page.Output);
    const candidate = { receipt: receipt(n) };

    expect(
      Option.isNone(
        decode({
          events: [{ ...candidate, $type: receiptEvent }],
          latestSeq: n,
        })
      )
    ).toBe(true);
    expect(
      Option.isSome(
        decode({ events: [{ ...candidate, $type: nextTag(n) }], latestSeq: n })
      )
    ).toBe(true);
  }
);

it.prop(
  "the envelope byte wrapper decodes exact binary data rather than exposing base64 text",
  [sequence, octets],
  ([n, bytes]) => {
    const envelope = Schema.decodeUnknownSync(Defs.EncryptedEnvelope)(
      cases(n, bytes).envelope.original
    );

    expect(envelope.ciphertext).toEqual(bytes);
  }
);
