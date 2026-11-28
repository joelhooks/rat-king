import { it } from "@effect/vitest";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Schema } from "effect";
import { expect } from "vitest";

import { parentOf, payloadOf, projectTraffic } from "../viewer/view.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 1 }));

const tid = (i: number) =>
  `3jzfcijpj2z${"234567abcdefghijklmnopqrstuvwxyz".charAt(Math.floor(i / 32))}${"234567abcdefghijklmnopqrstuvwxyz".charAt(i % 32)}`;

const did = (i: number) => `did:web:peer${i}.example.invalid`;

const event = (
  seq: number,
  message: number,
  sender: number,
  recipient: number,
  body?: string,
  resolvedFrom?: string
) => {
  const base = {
    ciphertextSize: 40,
    messageId: tid(message),
    recipientDid: did(recipient),
    recipientSeq: seq,
    senderDid: did(sender),
    seq,
    state: "accepted",
    time: "2026-10-06T00:00:00Z",
  };

  return Schema.decodeUnknownSync(Traffic.Entry)(
    Object.assign(
      base,
      body === undefined ? undefined : { body },
      resolvedFrom === undefined ? undefined : { resolvedFrom }
    )
  );
};

const payload = (patch: {
  readonly kind?: "message" | "ask" | "reply";
  readonly cc?: readonly string[];
  readonly from?: string;
  readonly to?: string;
  readonly reply?: { readonly parent: string; readonly root: string };
  readonly replyTo?: string;
  readonly thread?: string;
}) =>
  JSON.stringify({ body: "fixture message", from: "alpha/author", ...patch });

it.prop(
  "copies of one delivery fold into the first message while merging original addresses and recipients",
  [n, n],
  ([first, gap]) => {
    const events = [
      event(first, 1, 1, 3, payload({}), "route/first"),
      event(
        first + gap,
        1,
        1,
        4,
        payload({ from: "different/copy" }),
        "route/second"
      ),
    ];

    const view = projectTraffic(events);
    expect(view.map(({ name }) => name)).toEqual(["alpha", "route"]);
    const messages = view[0]?.threads[0]?.messages;
    expect(messages).toHaveLength(1);
    expect(messages?.[0]?.key).toBe(first);
    expect(messages?.[0]?.recipients).toEqual(new Set([did(3), did(4)]));
    expect(messages?.[0]?.addressed).toEqual(
      new Set(["route/first", "route/second"])
    );
  }
);

it.prop(
  "two senders reusing a TID do not merge their sealed traffic",
  [n, n],
  ([first, gap]) => {
    const view = projectTraffic([
      event(first, 1, 1, 3),
      event(first + gap, 1, 2, 4),
    ]);

    expect(view[0]?.threads.map(({ messages }) => messages[0]?.sender)).toEqual(
      [did(2), did(1)]
    );
    expect(view[0]?.name).toBe("Unassigned");
  }
);

it.prop(
  "a sealed delivery never joins a signed thread even if both carry the same TID",
  [n],
  ([first]) => {
    const view = projectTraffic([
      event(first, 1, 2, 3, payload({})),
      event(first + 1, 1, 4, 3),
    ]);

    expect(view.map(({ name }) => name)).toEqual(["alpha", "Unassigned"]);
    expect(view[1]?.threads[0]?.messages[0]?.mode).toBe("sealed");
    expect(view[0]?.threads[0]?.messages).toHaveLength(1);
  }
);

it.prop(
  "explicit reply root and parent independently override legacy thread and parent evidence",
  [n],
  ([seq]) => {
    const make = payload({
      kind: "reply",
      reply: { parent: tid(2), root: tid(1) },
      replyTo: tid(4),
      thread: tid(5),
    });

    const thread = projectTraffic([
      event(seq, 1, 1, 2, payload({})),
      event(seq + 1, 3, 2, 1, make),
    ])[0]?.threads[0];

    const reply = thread?.messages[1];
    expect(thread?.messages).toHaveLength(2);
    expect(reply && parentOf(reply)).toBe(tid(2));
  }
);

it.prop(
  "legacy children whose parents are visible inherit the earlier parent's resolved thread",
  [n],
  ([seq]) => {
    const thread = projectTraffic([
      event(seq, 1, 1, 2, payload({})),
      event(seq + 1, 2, 2, 1, payload({ kind: "reply", replyTo: tid(1) })),
      event(seq + 2, 3, 1, 2, payload({ kind: "reply", replyTo: tid(2) })),
    ])[0]?.threads;

    expect(thread).toHaveLength(1);
    expect(thread?.[0]?.messages.map((item) => item.id)).toEqual([
      tid(1),
      tid(2),
      tid(3),
    ]);
  }
);

it.prop(
  "unrelated participants do not resolve an ask by referencing the visible parent",
  [n, Schema.Literals(["sender", "recipient"])],
  ([seq, side]) => {
    const ask = event(seq, 1, 1, 2, payload({ kind: "ask" }));

    const reply = event(
      seq + 1,
      2,
      side === "sender" ? 9 : 2,
      side === "recipient" ? 9 : 1,
      payload({ kind: "reply", replyTo: tid(1) })
    );

    const thread = projectTraffic([ask, reply])[0]?.threads[0];
    expect(thread?.messages).toHaveLength(2);
    expect(thread?.asks[0]?.answered).toBe(false);
  }
);

it.prop(
  "project coverage includes explicit cc projects and addressed role names only once",
  [n],
  ([seq]) => {
    const view = projectTraffic([
      event(
        seq,
        1,
        1,
        2,
        payload({ cc: ["gamma/one", "gamma/two", "bare"], to: "delta/desk" }),
        "beta/alias"
      ),
    ]);

    expect(view.map(({ name }) => name)).toEqual([
      "alpha",
      "beta",
      "delta",
      "gamma",
    ]);
    expect(view.every(({ threads }) => threads[0]?.key === seq)).toBe(true);
  }
);

it.prop(
  "undecodable signed content stays visible as signed bytes without guessed payload metadata",
  [n],
  ([seq]) => {
    const body = `fixture-not-json-${seq}`;

    const message = projectTraffic([event(seq, 1, 1, 2, body)])[0]?.threads[0]
      ?.messages[0];

    expect(message).toMatchObject({ body, mode: "signed" });
    expect(message && payloadOf(message)).toBeUndefined();
  }
);
