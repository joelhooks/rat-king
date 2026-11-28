import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { base64url, unbase64url } from "../src/auth.ts";
import { encodePayload, PayloadJson, wakeIntent } from "../src/payload.ts";
import { tid } from "../src/tid.ts";

const int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const stamp = int(1_700_000_000_000, 1_900_000_000_000);

const word = Schema.String.check(Schema.isPattern(/^[a-z]{1,10}$/u));

const kind = Schema.Literals(["ask", "data", "message", "reply"]);

const decode = Schema.decodeUnknownOption(PayloadJson);

it.prop(
  "payload framing preserves bodies verbatim even if they look like nested JSON",
  [Schema.String, word],
  ([text, from]) => {
    const body = JSON.stringify({ text });
    expect(decode(JSON.stringify({ body, from }))).toMatchObject({
      value: { body, from },
    });
  }
);

it.prop(
  "a legacy payload does not invent quiet or routing metadata",
  [word, Schema.String],
  ([from, body]) => {
    expect(
      Schema.decodeSync(PayloadJson)(JSON.stringify({ body, from }))
    ).toEqual({ body, from });
  }
);

it.prop(
  "a bad name in any CC position rejects the whole payload",
  [word, word],
  ([from, peer]) => {
    expect(
      decode(JSON.stringify({ body: "test", cc: [peer, `${peer}/`], from }))
        ._tag
    ).toBe("None");
  }
);

it.prop(
  "quiet false has no wire representation",
  [word, kind],
  ([from, messageKind]) => {
    expect(
      decode(
        JSON.stringify({ body: "test", from, kind: messageKind, quiet: false })
      )._tag
    ).toBe("None");
  }
);

it.prop(
  "a present reply reference must include both parent and root",
  [word, Schema.Literals(["parent", "root"])],
  ([from, key]) => {
    expect(
      decode(JSON.stringify({ body: "test", from, reply: { [key]: from } }))
        ._tag
    ).toBe("None");
  }
);

it.prop(
  "an unknown kind does not degrade to ordinary mail",
  [word],
  ([wordValue]) => {
    expect(
      decode(
        JSON.stringify({
          body: "test",
          from: wordValue,
          kind: `future-${wordValue}`,
        })
      )._tag
    ).toBe("None");
  }
);

it.prop(
  "a summary above the hard wire maximum fails even for an otherwise valid message",
  [word, int(401, 480)],
  ([from, size]) => {
    expect(
      decode(JSON.stringify({ body: "test", from, summary: "x".repeat(size) }))
        ._tag
    ).toBe("None");
  }
);

it.prop(
  "exactly 400 summary units remain decodable for legacy senders",
  [word],
  ([from]) => {
    expect(
      decode(JSON.stringify({ body: "test", from, summary: "x".repeat(400) }))
        ._tag
    ).toBe("Some");
  }
);

it.effect.prop(
  "encoding a threaded reply leaves root, parent and CC order intact",
  [word, word, Schema.String],
  ([from, to, body]) =>
    Effect.gen(function* replyRoundTrip() {
      const payload = {
        body,
        cc: [`${to}-copy`, `${from}-copy`],
        from,
        kind: "reply" as const,
        quiet: true as const,
        reply: { parent: "parent", root: "root" },
        thread: `case-${to}`,
        to,
      };

      const encoded = yield* encodePayload(payload);
      expect(yield* Schema.decodeEffect(PayloadJson)(encoded)).toEqual(payload);
    })
);

it.prop(
  "an ask requests a wake even if both quiet and copy flags are set",
  [Schema.Boolean, Schema.Boolean],
  ([primary, record]) => {
    expect(wakeIntent("ask", primary, true, record, true)).toEqual({
      wakeReason: "ask",
      woke: true,
    });
  }
);

it.prop(
  "typed data remains quiet independent of the receiver position",
  [Schema.Boolean, Schema.Boolean],
  ([primary, quiet]) => {
    expect(wakeIntent("data", primary, quiet)).toEqual({
      wakeReason: "data",
      woke: false,
    });
  }
);

it.prop(
  "record delivery beats both quiet and copy routing reasons",
  [Schema.Literals(["reply", "message"]), Schema.Boolean],
  ([messageKind, primary]) => {
    expect(wakeIntent(messageKind, primary, true, true, true)).toEqual({
      wakeReason: "data",
      woke: false,
    });
  }
);

it.prop(
  "direct and copied replies keep distinct wake reasons",
  [Schema.Boolean],
  ([copy]) => {
    expect(wakeIntent("reply", true, false, false, copy)).toEqual(
      copy
        ? { wakeReason: "cc", woke: false }
        : { wakeReason: "reply", woke: true }
    );
  }
);

it.prop(
  "legacy bodies still wake a direct recipient",
  [Schema.Boolean],
  ([primary]) => {
    expect(wakeIntent(undefined, primary)).toEqual(
      primary
        ? { wakeReason: "to", woke: true }
        : { wakeReason: "cc", woke: false }
    );
  }
);

it.prop(
  "the next millisecond sorts after the largest intra-millisecond suffix",
  [stamp],
  ([now]) => {
    expect(tid(now, 1023, 999) < tid(now + 1, 0, 0)).toBe(true);
  }
);

it.prop(
  "one microsecond outranks every clock-id bit",
  [stamp, int(0, 998)],
  ([now, micros]) => {
    expect(tid(now, 1023, micros) < tid(now, 0, micros + 1)).toBe(true);
  }
);

it.prop(
  "clock identifiers outside ten bits cannot perturb the timestamp",
  [stamp, int(0, 1023), int(1, 100)],
  ([now, clock, extra]) => {
    expect(tid(now, clock + 1024 * extra)).toBe(tid(now, clock));
  }
);

it.prop(
  "microsecond input keeps only its absolute sub-millisecond portion",
  [stamp, int(0, 999), int(1, 100)],
  ([now, micros, extra]) => {
    expect(tid(now, 3, -(micros + extra * 1000))).toBe(tid(now, 3, micros));
  }
);

it.prop(
  "current timestamps emit 13 lexicon TID alphabet characters",
  [stamp, int(0, 1023), int(0, 999)],
  ([now, clock, micros]) => {
    expect(tid(now, clock, micros)).toMatch(/^[2-7a-z]{13}$/u);
  }
);

it.prop(
  "service-auth byte encoding is URL-safe and round-trips without padding",
  [Schema.Array(int(0, 255)).check(Schema.isMaxLength(96))],
  ([bytes]) => {
    const encoded = base64url(Uint8Array.from(bytes));
    expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/u);
    expect(unbase64url(encoded)).toEqual(Uint8Array.from(bytes));
  }
);
