import { it } from "@effect/vitest";
import * as Prefs from "@rat-king/lexicon/attention.prefs";
import { Duration, Effect, Option, Random, Schema } from "effect";
import { expect } from "vitest";

import {
  attend,
  formatReason,
  forwardNames,
  isOperator,
  Reasons,
  reasonTone,
  Verdicts,
} from "../src/attend.ts";
import type { Arrival, Levers } from "../src/attend.ts";
import { sendingOptions } from "../src/compose.ts";
import { admissionBackoff, admissionCeiling, markVia } from "../src/ratking.ts";
import { epoch, id, integer } from "./client-rule-inputs.ts";

const levers = (fields: Partial<Prefs.MainValue> = {}): Levers => ({
  enabled: true,
  prefs: Schema.decodeUnknownSync(Prefs.Main)({
    allow: [],
    forward: [],
    log: false,
    model: { body: "never", kind: "none", timeoutMs: 1000 },
    mute: [],
    refuse: [],
    version: "0.1",
    ...fields,
  }),
});

const judgeWake = Option.some(
  Verdicts.Now({ reason: Reasons.judge({ facts: ["to"] }) })
);

const consider = (arrival: Arrival, now: number, settings: Levers = {}) =>
  attend(arrival, settings, now, undefined, judgeWake);

it.prop(
  "a judge wake cannot turn direct sender-quiet mail into a new turn",
  [epoch, id],
  ([now, n]) => {
    expect(
      consider({ kind: "reply", quiet: true, sender: `fixture-${n}` }, now)
    ).toEqual(
      Verdicts.Next({ reason: Reasons.intent({ facts: ["quiet", "reply"] }) })
    );
  }
);

it.prop(
  "a judge wake cannot bypass a passive copy's digest window",
  [epoch, integer(1, 60)],
  ([now, digestMinutes]) => {
    expect(
      consider({ copy: true, digestMinutes, kind: "message" }, now)
    ).toEqual(
      Verdicts.Later({
        reason: Reasons.intent({ facts: ["cc", "digest"] }),
        window: digestMinutes * 60_000,
      })
    );
  }
);

it.prop(
  "an explicitly routed relay wake wins over quiet and the parent being a copy",
  [epoch, id],
  ([now, n]) => {
    const result = consider(
      {
        copy: true,
        kind: "reply",
        quiet: true,
        relay: `fixture-${n}`,
        routedWake: true,
      },
      now
    );

    expect(result).toEqual(
      Verdicts.Now({ reason: Reasons.intent({ facts: ["to"] }) })
    );
  }
);

it.prop(
  "a held relay copy stays held for its receiver's digest, not a judge wake",
  [epoch, id, integer(1, 120)],
  ([now, n, minutes]) => {
    const sender = `fixture-${n}`;

    const result = consider(
      { kind: "message", relay: "fixture-route", routedCopy: true, sender },
      now,
      levers({ digest: [{ minutes, name: sender }] })
    );

    expect(result).toEqual(
      Verdicts.Later({
        reason: Reasons.lever({ facts: ["digest"] }),
        window: minutes * 60_000,
      })
    );
  }
);

it.prop(
  "a receiver can hide a routed relay copy even when their sender digest also matches",
  [epoch, id, integer(1, 60)],
  ([now, n, minutes]) => {
    const sender = `fixture-${n}`;
    const filter = `rule-${n}`;

    const result = consider(
      { kind: "message", relay: "fixture-route", routedCopy: true, sender },
      now,
      levers({
        digest: [{ minutes, name: sender }],
        rules: [{ id: filter, match: { from: sender }, route: "hide" }],
      })
    );

    expect(result).toEqual(
      Verdicts.Never({ reason: Reasons.lever({ facts: [], rule: filter }) })
    );
  }
);

it.prop(
  "a wake filter on a relay copy leaves the delivery passive",
  [epoch, id],
  ([now, n]) => {
    const sender = `fixture-${n}`;

    const result = consider(
      { kind: "reply", relay: "fixture-route", routedCopy: true, sender },
      now,
      levers({
        rules: [{ id: `rule-${n}`, match: { from: sender }, route: "wake" }],
      })
    );

    expect(result).toEqual(
      Verdicts.Next({ reason: Reasons.intent({ facts: ["cc"] }) })
    );
  }
);

it.prop(
  "a satisfied or timed-out wake condition keeps the original visible without a second wake",
  [Schema.Literals(["matched", "timedOut"]), epoch],
  ([wakeStatus, now]) => {
    const arrival = { kind: "message", wakeStatus } satisfies Arrival;
    expect(attend(arrival, {}, now, undefined, Option.none())).toEqual(
      Verdicts.Next({ reason: Reasons.intent({ facts: ["to"] }) })
    );
  }
);

it.prop(
  "failed wake conditions do not suppress the original delivery",
  [Schema.Literals(["failed", "targetGone"]), epoch],
  ([wakeStatus, now]) => {
    const arrival = { kind: "reply", wakeStatus } satisfies Arrival;
    expect(attend(arrival, {}, now, undefined, Option.none())).toEqual(
      Verdicts.Now({ reason: Reasons.intent({ facts: ["to", "reply"] }) })
    );
  }
);

it.prop(
  "an authenticated sender overrides a misleading operator display name",
  [id, Schema.Literals(["joel", "operator"])],
  ([n, from]) => {
    expect(
      isOperator({
        from,
        kind: "message",
        sender: `fixture-${n}`,
        verified: true,
      })
    ).toBe(false);
  }
);

it.prop(
  "delegated mail cannot forward again even when its sender preference would fan out",
  [id, id],
  ([first, second]) => {
    const settings = levers({ forward: [`fixture-${first}`] });
    expect(
      forwardNames({ delegatedTo: `reader-${second}`, kind: "ask" }, settings)
    ).toEqual([]);
  }
);

it.prop(
  "one outbound forward is selected per name in first-appearance order",
  [id, id],
  ([first, second]) => {
    const a = `alpha-${first}`;
    const b = `beta-${second}`;
    expect(
      forwardNames({ kind: "message" }, levers({ forward: [a, b, a, b] }))
    ).toEqual([a, b]);
  }
);

it.prop(
  "filter notices identify the actual rule even when the delivery looks digest-held",
  [id],
  ([n]) => {
    expect(
      formatReason(Reasons.lever({ facts: ["digest"], rule: `rule-${n}` }))
    ).toBe(`filter: rule-${n}`);
  }
);

it.prop(
  "a held digest takes precedence over relay and reply in tone",
  [Schema.Array(Schema.Literals(["cc", "quiet", "relay", "ask", "reply"]))],
  ([facts]) => {
    expect(reasonTone(Reasons.intent({ facts: [...facts, "digest"] }))).toBe(
      "held"
    );
  }
);

it.prop(
  "send options preserve explicit encryption and critical overrides including false",
  [Schema.Boolean, Schema.Boolean, Schema.Boolean],
  ([encrypt, critical, ccOnPurpose]) => {
    expect(sendingOptions({ ccOnPurpose, critical, encrypt }).options).toEqual({
      ccOnPurpose,
      critical,
      encrypt,
    });
  }
);

it.prop(
  "a quiet send retains its chosen thread rather than making a new root",
  [id],
  ([n]) => {
    const thread = `fixture/root-${n}`;
    expect(sendingOptions({ quiet: true, thread }).options).toEqual({
      quiet: true,
      thread,
    });
  }
);

it.prop(
  "a headless via marker preserves reply parent, thread, and encryption while hiding the session suffix in the subject",
  [id, id, Schema.Boolean],
  ([n, parent, encrypt]) => {
    const options = {
      encrypt,
      kind: "reply" as const,
      replyTo: {
        messageId: `fixture-${parent}`,
        senderDid: "did:web:fixture.invalid",
      },
      thread: `thread-${n}`,
    };

    const result = markVia(
      `fixture-${n} (session-${parent})`,
      `reply-${n}`,
      options
    );

    expect(result).toMatchObject({
      success: { options: { ...options, summary: `via fixture-${n}` } },
    });
  }
);

it.prop(
  "headless attribution leaves text that resembles a typed record as a marked literal string",
  [id],
  ([n]) => {
    const body = JSON.stringify({ $type: "fixture.record", value: n });
    expect(markVia(`fixture-${n}`, body)).toMatchObject({
      success: { body: `↳ via headless Pi fixture-${n}\n\n${body}` },
    });
  }
);

it.effect.prop(
  "admission retries draw from the upper half of a ceiling that doubles from one second to fifteen, so senders spread out after a restart",
  [Schema.String, integer(1, 50)],
  ([seed, attempt]) =>
    Effect.gen(function* spread() {
      const ceiling = Math.min(1000 * 2 ** (attempt - 1), 15_000);

      expect(admissionCeiling(attempt)).toBe(ceiling);

      const delays = yield* Effect.forEach(Array.from({ length: 64 }), () =>
        admissionBackoff(attempt).pipe(Effect.map(Duration.toMillis))
      );

      expect(
        delays.every((delay) => delay >= ceiling / 2 && delay <= ceiling)
      ).toBe(true);
      expect(Math.max(...delays) - Math.min(...delays)).toBeGreaterThan(
        ceiling / 4
      );
    }).pipe(Random.withSeed(seed))
);
