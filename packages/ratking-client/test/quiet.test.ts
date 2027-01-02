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
  askHint,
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

const Wanted = Schema.Literals([
  "Can you check the show?",
  "Badge, one question: may I start the run?",
  "Which of the two did you mean?",
  "Is this yours?",
  "Well done, Badge, can you check it?",
  "Dry already, can I open it?",
  "Shall I open it?",
  "Should we open it?",
  "Could you check it?",
  "Would you check it?",
  "Will you check it?",
  "Do you have the lid?",
  "What made you open it?",
  "When must you open it?",
  "Where must you put it?",
  "Who told you?",
  "How must you open it?",
  "Please tell me the time.",
  "Please show me the lid.",
  "Please reply today.",
  "Please answer today.",
  "Let me know whether it fits.",
  "Let me know what fits.",
  "Please send me the receipt.",
  "Please just confirm the time.",
  "Let me know which one you want.",
]);

const Unasked = Schema.Literals([
  "The report landed.",
  "Please keep the old file.",
  "Who broke it?",
  "If it fails, please tell me.",
  "Let me know when it's done.",
  "Please reply unless it is dry.",
  "Please reply once it is dry.",
  "Please confirm when it is dry.",
  "Until it is dry, please tell me nothing.",
  "In case it breaks, please tell me.",
  "One two three four, can you check it?",
  "> Can you check the show?",
  'The button says "Can you check the show?" now.',
  "The button says “Can you check the show?” now.",
  "Logged `Can you check the show?` twice.",
  "See https://example.invalid/can-you?",
  "See https://example/can/you?",
  "What broke it is known. You have the fix.",
]);

const Lead = Schema.Literals(["", "- ", "2. ", "**", "## ", "**Open:** "]);

const asks = (body: string, summary?: string) =>
  askHint({ body, summary }) !== undefined;

it.prop(
  "a loud letter reads like a request when its summary, the start of a line or its last sentence asks the reader for an answer",
  [
    Wanted,
    Unasked,
    Lead,
    Schema.Literals(["\n", "\r\n", "\u2028", "\n\n"]),
    Schema.Literals(["SR 🐀", "S/R"]),
  ],
  ([wanted, other, lead, gap, sign]) => {
    expect(asks(other, other)).toBe(false);
    expect(asks(other, `Report landed. ${wanted}`)).toBe(true);
    expect(asks(`${other}${gap}${lead}${wanted} It is late.${gap}Bye.`)).toBe(
      true
    );
    expect(asks(`News.${gap}It is late. ${wanted} ${sign}`)).toBe(true);
    expect(asks(`News.${gap}It is late. ${wanted}${gap}That is all.`)).toBe(
      false
    );
  }
);

it.prop(
  "a letter that says it wants no answer never reads like a request",
  [
    Wanted,
    Schema.Literals([
      "No answer needed.",
      "No need to reply.",
      "Reply only if it breaks.",
      "Only write if it breaks.",
      "You don't need to answer.",
      "You don’t need to answer.",
      "Nothing for you to do.",
    ]),
  ],
  ([wanted, none]) => {
    expect(askHint({ body: `${wanted} ${none}` })).toBeUndefined();
    expect(askHint({ body: wanted, summary: none })).toBeUndefined();
  }
);

const LONG_ROWS = [
  "-",
  "_",
  "'",
  "’",
  "─",
  "--- | ",
  "│ ",
  "12 345  ",
  " ",
  "\t",
  "\r",
  "\r\n",
  "\n",
  "\u2028",
  ".",
  ":",
  "“",
  '"',
  "`",
  "> ",
  "\n> ",
  "\n- ",
  "a ",
  "a-",
  "1",
  "you ",
  "can you ",
  "please ",
  "No only if ",
] as const;

it.prop(
  "the request hint takes no longer than a blink for a long row of anything between a word and a question",
  [
    Schema.Literals(LONG_ROWS),
    Schema.Literals(["", "Results ", "Two words ", "can "]),
    Schema.Literals(["", " fine?", " can you check it?"]),
    Schema.Literals([2000, 19_000, 1_000_000]),
  ],
  ([row, before, after, size]) => {
    const body = `${before}${row.repeat(Math.ceil(size / row.length))}${after}`;
    const started = performance.now();

    askHint({ body, summary: body });
    expect(performance.now() - started).toBeLessThan(1000);
  },
  { arbitrary: { runs: 400 }, timeout: 60_000 }
);

it.prop(
  "the request hint reads the first 20,000 characters and nothing after them",
  [Schema.Literals(["It is dry.\n", "\n", "- It is dry.\n"])],
  ([row]) => {
    const question = "Can you check it?";

    const upTo = (size: number) =>
      row.repeat(Math.ceil(size / row.length)).slice(-size);

    expect(asks(`${upTo(20_000 - question.length)}${question}`)).toBe(true);
    expect(asks(`${upTo(20_001 - question.length)}${question}`)).toBe(false);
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
