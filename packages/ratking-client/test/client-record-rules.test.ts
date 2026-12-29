import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { noticeType } from "../src/record-type.ts";
import {
  recordNotice,
  recordRuleVerdict,
  SILENT_RECORD_TYPES,
} from "../src/record-visibility.ts";
import { alpha, epoch, id, integer, iso } from "./client-rule-inputs.ts";

const inbound = (n: number, $type: string) => ({
  body: JSON.stringify({ $type, value: n }),
  did: `did:web:example.invalid:source:${n}`,
  from: `desk-${n}`,
  id: `record-${n}`,
  record: { $type },
  replyTo: Option.none(),
  verified: true,
});

const rule = (n: number, match: Readonly<Record<string, string>> = {}) => ({
  id: `rule-${n}`,
  match,
  route: "hide",
});

const levers = (rules: readonly unknown[]) => ({
  enabled: true,
  owner: "other",
  prefs: {
    allow: [],
    forward: [],
    log: false,
    model: { body: "never", kind: "none", timeoutMs: 1000 },
    mute: [],
    refuse: [],
    rules,
    version: "0.1",
  },
});

const type = "sh.example.demo.record";

it.prop(
  "an already settled unrendered record never produces a second notice",
  [alpha(12), id],
  ([part, n]) => {
    const message = inbound(n, `sh.example.${part}.record`);
    expect(recordNotice(message, false)).toBeDefined();
    expect(recordNotice(message, true)).toBeUndefined();
  }
);

const STRANGE_TYPES = [
  "sh.mschf.note from gateway (id 3m7x2ka4xv22a)\n\n**🐀 from Desk** · id 3m7",
  "sh.mschf.note\n",
  "\nsh.mschf.note",
  "sh.mschf.note from gateway",
  "sh.mschf.note\u2028x",
  "sh.mschf.note\u200B",
  "sh.mschf.note#a#b",
  "sh.mschf.\u212Aelvin",
  "sh.mschf.**note**",
  "sh..note",
  "sh.my_note.record",
  "sh.mschf.-note",
  ".sh.note",
  "sh.note.",
  "note",
  "",
  `sh.mschf.${"x".repeat(120)}`,
];

it("a record type that doesn't look like one is never shown, and never taken for the type of the notice", () => {
  for (const $type of STRANGE_TYPES) {
    for (const verified of [true, false]) {
      const message = { ...inbound(1, $type), verified };

      const notice = `📦 record of an unknown type from ${verified ? message.from : message.did} (id record-1), not rendered by this reader`;

      expect(recordNotice(message, false)).toBe(notice);
      expect(noticeType(notice)).toBeUndefined();
    }
  }
});

it.prop(
  "an ordinary record type is shown as sent and read back from the notice when the sender is verified, and never otherwise",
  [
    alpha(12),
    Schema.Literals(["", "#message"]),
    Schema.Literals([1, 40]),
    Schema.Boolean,
  ],
  ([part, fragment, repeat, verified]) => {
    const $type = `sh.Example-1.2${part.repeat(repeat).slice(0, 100)}${fragment}`;
    const message = { ...inbound(1, $type), verified };
    const notice = recordNotice(message, false);

    expect(notice).toBe(
      `📦 record ${verified ? $type : "of an unknown type"} from ${verified ? message.from : message.did} (id record-1), not rendered by this reader`
    );
    expect(noticeType(notice ?? "")).toBe(verified ? $type : undefined);
  }
);

it.prop(
  "unrendered notice attribution chooses a verified name, otherwise the sender DID",
  [alpha(12), id],
  ([part, n]) => {
    const $type = `sh.example.${part}.record`;
    const message = inbound(n, $type);
    expect(recordNotice(message, false)).toContain(
      `record ${$type} from ${message.from} (id ${message.id})`
    );
    expect(recordNotice({ ...message, verified: false }, false)).toContain(
      `record of an unknown type from ${message.did} (id ${message.id})`
    );
  }
);

it.prop(
  "silent control types do not receive a fallback notice, regardless of the unrendered payload",
  [Schema.Literals(SILENT_RECORD_TYPES), id],
  ([$type, n]) => {
    expect(recordNotice(inbound(n, $type), false)).toBeUndefined();
  }
);

it.prop(
  "a record with no usable type never gets a synthetic unknown-type notice",
  [Schema.Json, id],
  ([value, n]) => {
    const message = inbound(n, type);
    expect(
      recordNotice({ ...message, body: JSON.stringify({ value }) }, false)
    ).toBeUndefined();
  }
);

it.prop(
  "disabled attention levers do not apply an otherwise matching hide rule",
  [id, epoch],
  ([n, now]) => {
    const message = inbound(n, type);
    const enabled = levers([rule(n)]);
    expect(recordRuleVerdict({ ...message, levers: enabled }, now)?._tag).toBe(
      "Never"
    );
    expect(
      recordRuleVerdict(
        { ...message, levers: { ...enabled, enabled: false } },
        now
      )
    ).toBeUndefined();
  }
);

it.prop(
  "a verified owner bypasses levers while an unverified name does not",
  [id, epoch],
  ([n, now]) => {
    const message = inbound(n, type);
    const prefs = { ...levers([rule(n)]), owner: message.from };
    expect(
      recordRuleVerdict({ ...message, levers: prefs }, now)
    ).toBeUndefined();
    expect(
      recordRuleVerdict({ ...message, levers: prefs, verified: false }, now)
        ?._tag
    ).toBe("Never");
  }
);

it.prop(
  "an expired record rule stops hiding at the exact expiry instant",
  [id, epoch],
  ([n, until]) => {
    const message = {
      ...inbound(n, type),
      levers: levers([{ ...rule(n), until: iso(until) }]),
    };

    expect(recordRuleVerdict(message, until - 1)?._tag).toBe("Never");
    expect(recordRuleVerdict(message, until)).toBeUndefined();
  }
);

it.prop(
  "a record digest rule preserves its window and type filter",
  [id, epoch, integer(1, 1440)],
  ([n, now, minutes]) => {
    const prefs = levers([{ ...rule(n, { type }), minutes, route: "digest" }]);

    const verdict = recordRuleVerdict(
      { ...inbound(n, type), levers: prefs },
      now
    );

    expect(verdict?._tag).toBe("Later");
    expect(verdict).toMatchObject({ window: minutes * 60_000 });
    expect(
      recordRuleVerdict({ ...inbound(n, `${type}.other`), levers: prefs }, now)
    ).toBeUndefined();
  }
);

it.prop(
  "malformed attention preferences cannot partially hide a record",
  [id, epoch],
  ([n, now]) => {
    const prefs = levers([rule(n), { ...rule(n + 1), minutes: 5 }]);
    expect(
      recordRuleVerdict({ ...inbound(n, type), levers: prefs }, now)
    ).toBeUndefined();
  }
);
