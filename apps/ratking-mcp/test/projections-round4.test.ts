import { it } from "@effect/vitest";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import type { Inbound } from "../../../packages/ratking-client/src/payload.ts";
import { entry, refusal } from "../src/tools.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const Internal = Schema.TaggedStruct("Internal", {
  code: Schema.optionalKey(Schema.String),
});

const Notice = Schema.TaggedStruct("Notice", {
  why: Schema.optionalKey(Schema.String),
});

const Held = Schema.TaggedStruct("LeaseHeld", {
  expiresAt: Schema.optionalKey(Schema.String),
  holder: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

const textEntry = (n: number, fields: Partial<Inbound> = {}): Peeked => ({
  encrypted: false,
  received: {
    body: `body ${n}`,
    cc: false,
    did: `did:web:fixture${n}.example.invalid`,
    from: `fixture${n}`,
    id: `item-${n}`,
    kind: "message",
    label: Option.none(),
    replyTo: Option.none(),
    summary: Option.none(),
    verified: true,
    ...fields,
  },
  redelivered: false,
  seq: n,
  state: "delivered",
});

it.prop(
  "MCP inbox keeps the original conversation root rather than the immediate reply parent",
  [count],
  ([n]) => {
    const parent = `parent-${n}`;
    const root = `root-${n}`;
    expect(
      entry(
        textEntry(n, {
          reply: { parent, root },
          replyTo: Option.some(parent),
          thread: `legacy-${n}`,
        })
      )
    ).toMatchObject({ replyTo: parent, thread: root });
  }
);

it.prop(
  "MCP inbox uses a legacy thread when present and otherwise the presented message ID",
  [count],
  ([n]) => {
    expect(entry(textEntry(n, { thread: `legacy-${n}` }))).toMatchObject({
      thread: `legacy-${n}`,
    });
    expect(entry(textEntry(n))).toMatchObject({ thread: `item-${n}` });
  }
);

it.prop(
  "optional textual fields project to explicit nulls and an empty cc list",
  [count],
  ([n]) => {
    expect(entry(textEntry(n))).toMatchObject({
      cc: [],
      replyTo: null,
      summary: null,
      to: null,
    });
  }
);

it.prop(
  "MCP preserves the address and summary supplied by the mailbox rather than substituting a default",
  [count],
  ([n]) => {
    const fields = {
      ccNames: [`copy${n}`, `other${n}`],
      summary: Option.some(`subject ${n}`),
      to: `target${n}`,
    };

    expect(entry(textEntry(n, fields))).toMatchObject({
      body: `body ${n}`,
      cc: fields.ccNames,
      kind: "message",
      summary: `subject ${n}`,
      to: fields.to,
    });
  }
);

it.prop(
  "MCP uses observed delivery flags instead of reconstructing them from text",
  [count, Schema.Boolean, Schema.Boolean, Schema.Boolean],
  ([n, encrypted, redelivered, verified]) => {
    const mail = textEntry(n, { encrypted: !encrypted, verified });
    expect(entry({ ...mail, encrypted, redelivered })).toMatchObject({
      encrypted,
      redelivered,
      seq: n,
      state: "delivered",
      verified,
    });
  }
);

it.prop(
  "typed inbox records preserve their nested JSON instead of falling back to text fields",
  [Schema.Json, count],
  ([detail, n]) => {
    const item = textEntry(n);
    const record = { $type: "sh.example.fixture", detail };

    const projected = entry({
      ...item,
      received: {
        did: item.received.did,
        from: item.received.from,
        id: item.received.id,
        record,
        replyTo: item.received.replyTo,
        verified: item.received.verified,
      },
    });

    expect(projected).toMatchObject({
      kind: "record",
      recordJson: JSON.stringify(record),
      seq: n,
    });
    expect(projected).not.toHaveProperty("body");
  }
);

it.prop(
  "a typed fault prefers the external code over the internal tag",
  [count],
  ([n]) => {
    expect(refusal(Internal.make({ code: `External${n}` })).failed).toBe(
      `External${n}`
    );
    expect(refusal(Internal.make({})).failed).toBe("Internal");
  }
);

it.prop(
  "non-lease refusals prefer reason to why and still explain an otherwise empty fault",
  [count],
  ([n]) => {
    const fault = Notice.make({ why: `alternate ${n}` });
    expect(refusal({ ...fault, reason: `primary ${n}` }).why).toBe(
      `primary ${n}`
    );
    expect(refusal(fault).why).toBe(`alternate ${n}`);
    expect(refusal(Notice.make({})).why).toBe(
      "The client refused this operation."
    );
  }
);

it.prop(
  "lease refusals keep the holder evidence and never advise blindly acknowledging mail",
  [count],
  ([n]) => {
    const holder = `reader${n}`;
    const expiresAt = `deadline-${n}`;

    const rejected = refusal(
      Held.make({ expiresAt, holder, reason: "ordinary reason" })
    );

    expect(rejected.why).toBe(
      `Reader ${holder} holds this name until ${expiresAt}; nothing was taken.`
    );
    expect(rejected.next).toContain(
      "retry ack after the current reader releases its lease"
    );
    expect(refusal(Held.make({ holder })).why).toContain("until unknown");
  }
);
