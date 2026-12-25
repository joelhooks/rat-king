import { it } from "@effect/vitest";
import * as Send from "@rat-king/lexicon/mailbox.send";
import {
  attend,
  formatReason,
  reasonTone,
  Reasons,
  Verdicts,
} from "@rat-king/ratking-client/attend";
import {
  ccAddressed,
  fyiHint,
  quietHint,
} from "@rat-king/ratking-client/cc-lint";
import {
  recipientLevels,
  recipientLines,
  unreadLine,
  storedReason,
} from "@rat-king/ratking-client/delivery";
import { Effect, Option, Predicate, Schema } from "effect";
import { expect } from "vitest";

import { defaultPreferences } from "../../mailbox-client/src/attention.ts";
import {
  AgentName,
  Kind,
  Payload,
  ReplyRef,
  SUMMARY_HARD_MAX,
} from "../../mailbox-client/src/payload.ts";

const ArrivalSample = Schema.Struct({
  digestMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ maximum: 1440, minimum: 1 }))
  ),
  kind: Schema.Literals(["message", "reply"]),
  wakeStatus: Schema.optionalKey(
    Schema.Literals(["matched", "timedOut", "targetGone", "failed"])
  ),
});

it.prop(
  "Quiet sender intent is held without receiver levers",
  [ArrivalSample],
  ([sample]) => {
    const verdict = attend(
      { ...sample, quiet: true },
      {},
      0,
      undefined,
      Option.none()
    );

    expect(verdict._tag).toBe(
      sample.digestMinutes === undefined ? "Next" : "Later"
    );
    expect(verdict.reason.facts).toContain("quiet");
    expect(verdict.reason.facts).not.toContain("cc");
    expect(reasonTone(verdict.reason)).toBe(
      sample.digestMinutes === undefined ? "quiet" : "held"
    );
    expect(formatReason(verdict.reason)).toBe(
      sample.digestMinutes === undefined
        ? "quiet: sender"
        : "held: quiet digest"
    );
    expect(storedReason(formatReason(verdict.reason))?.facts).toContain(
      "quiet"
    );

    if (Predicate.isTagged(verdict, "Later")) {
      expect(verdict.window).toBe((sample.digestMinutes ?? 0) * 60_000);
    }
  }
);

it.prop(
  "A quiet message from an owner or operator stays held",
  [ArrivalSample, Schema.Literals(["joel", "operator", "owner"])],
  ([sample, sender]) => {
    const verdict = attend(
      { ...sample, quiet: true, sender, verified: true },
      {
        enabled: true,
        owner: "owner",
        prefs: { ...defaultPreferences(), refuse: [sender] },
      },
      0,
      undefined,
      Option.some(Verdicts.Never({ reason: Reasons.judge({ facts: [] }) }))
    );

    expect(verdict._tag).toBe(
      sample.digestMinutes === undefined ? "Next" : "Later"
    );
    expect(verdict.reason.facts).toContain("quiet");
  }
);

it.prop(
  "Quiet cannot suppress an ask, even on a copy",
  [Schema.Boolean],
  ([copy]) => {
    expect(
      attend(
        { copy, digestMinutes: 10, kind: "ask", quiet: true },
        {},
        0,
        undefined,
        Option.none()
      )._tag
    ).toBe("Now");
    expect(
      recipientLevels("owner", ["other"], "ask", true).map(
        (recipient) => recipient.level
      )
    ).toEqual(["wake", "wake"]);
  }
);

it.prop(
  "Quiet primary receipts say no wake for messages and replies",
  [Schema.Literals(["message", "reply"])],
  ([kind]) => {
    const recipients = recipientLevels("owner", [], kind, true);
    expect(recipients).toEqual([{ level: "quiet", name: "owner" }]);
    expect(recipientLines(recipients).join("\n")).toContain(
      "quiet copy, no wake"
    );
    expect(recipientLines(recipients).join("\n")).not.toContain("woken");
  }
);

it.prop(
  "A receiver may refuse quiet mail, but a model wake suggestion cannot start a turn",
  [ArrivalSample, Schema.Boolean],
  ([sample, refuse]) => {
    const suggestion = Verdicts.Now({
      reason: Reasons.judge({ facts: ["to"] }),
    });

    const verdict = attend(
      { ...sample, quiet: true, sender: "peer", verified: true },
      {
        enabled: true,
        prefs: { ...defaultPreferences(), refuse: refuse ? ["peer"] : [] },
      },
      0,
      undefined,
      Option.some(suggestion)
    );

    const held = sample.digestMinutes === undefined ? "Next" : "Later";
    expect(verdict._tag).toBe(refuse ? "Never" : held);
    expect(verdict.reason._tag).toBe(refuse ? "lever" : "intent");
  }
);

it.prop(
  "FYI status headings get a hint unless the body requests action",
  [
    Schema.Literals([
      "FYI: deploy finished",
      "FYI update: report landed",
      "FYI: check passed",
    ]),
    Schema.Boolean,
  ],
  ([summary, request]) => {
    const body = request ? "Please verify the receipt." : "No action needed.";
    expect(fyiHint({ body, summary, to: "peer" }) !== undefined).toBe(!request);
  }
);

const hint = (summary: string, body: string) =>
  quietHint({ body, summary, to: "peer" });

it.prop(
  "A quiet message that asks for something warns its sender; a status, a link or a stated no-action note does not",
  [
    Schema.Literals([
      "Can you check the show?",
      "Not carded yet. Check the show, then resend.",
      "Please vet the show.",
    ]),
    Schema.Literals([
      "Update: the report landed.",
      "Deploy finished",
      "Report: https://example.invalid/report?page=1",
      "FYI: check passed",
    ]),
  ],
  ([request, status]) => {
    expect(hint(status, request)).toContain("peer");
    expect(hint(request, status)).toContain("peer");
    expect(hint(status, status)).toBeUndefined();
    expect(hint(request, "No reply needed.")).toBeUndefined();
  }
);

it.prop(
  "the quiet warning reads 200,000 blank characters without stalling the sender",
  [Schema.Literals(["\n", " ", "\r\n", ".", "- ", "\n- "])],
  ([filler]) => {
    const started = performance.now();
    const blank = filler.repeat(200_000 / filler.length);

    expect(hint("Status", blank)).toBeUndefined();
    expect(hint("Status", `${blank}\nplease check`)).toContain("peer");
    expect(performance.now() - started).toBeLessThan(2000);
  }
);

const addressed = (body: string) =>
  Option.map(
    ccAddressed({ cc: ["peer"], texts: [body], to: "owner" }),
    ({ snippet }) => snippet
  );

it.prop(
  "the cc check and the FYI hint read 200,000 blank characters without stalling the sender, and still see the ask after them",
  [
    Schema.Literals(["\n", " ", "\r\n", "\r", "\u2028", "> ", "\n- "]),
    Schema.Literals(["", "ask for", "ask for:"]),
  ],
  ([filler, lead]) => {
    const started = performance.now();
    const blank = `${lead}${filler.repeat(200_000 / filler.length)}`;

    expect(addressed(`${blank}.`)).toEqual(Option.none());
    expect(fyiHint({ body: `FYI: done${blank}.`, to: "peer" })).toContain(
      "FYI"
    );
    expect(addressed(`${blank}\n> ask for: @peer`)).toEqual(
      Option.some("> ask for: @peer")
    );
    expect(performance.now() - started).toBeLessThan(2000);
  },
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);

const OldPayload = Schema.Struct({
  body: Schema.String,
  cc: Schema.optionalKey(Schema.Array(AgentName)),
  from: AgentName,
  kind: Schema.optionalKey(Kind),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  reply: Schema.optionalKey(ReplyRef),
  replyTo: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(SUMMARY_HARD_MAX))
  ),
  thread: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(AgentName),
});

it.effect.prop(
  "The old schema ignores quiet and retains waking intent",
  [Payload],
  ([payload]) =>
    Effect.gen(function* oldReader() {
      const decoded = yield* Schema.decodeUnknownEffect(OldPayload)({
        ...payload,
        quiet: true,
      });

      expect(decoded).not.toHaveProperty("quiet");
      expect(decoded).toEqual(yield* Schema.decodeEffect(OldPayload)(payload));
      expect(
        attend(
          { kind: decoded.kind ?? "message" },
          {},
          0,
          undefined,
          Option.none()
        )._tag
      ).toBe("Now");
    })
);

it.each([
  { figures: {}, says: undefined },
  { figures: { quietWaiting: 3 }, says: undefined },
  {
    figures: { lastAckAt: "2026-12-25T09:59:00.000Z", quietWaiting: 1 },
    says: "This name last read mail 2 h ago; 1 quiet message has arrived since. If it must act today, wake it: send with to: and without quiet.",
  },
  {
    figures: { lastAckAt: "2026-12-22T12:00:00.000Z", quietWaiting: 1000 },
    says: "This name last read mail 3 d ago; 1000 or more quiet messages have arrived since. If it must act today, wake it: send with to: and without quiet.",
  },
])("a quiet receipt says how far behind the reader is: $says", (sample) => {
  const answer = Schema.decodeUnknownSync(
    Schema.Struct({
      lastAckAt: Send.Output.schema.fields.lastAckAt,
      quietWaiting: Send.Output.schema.fields.quietWaiting,
    })
  )(sample.figures);

  expect(
    Option.getOrUndefined(
      unreadLine(answer, Date.parse("2026-12-25T12:00:00.000Z"))
    )
  ).toBe(sample.says);
});
