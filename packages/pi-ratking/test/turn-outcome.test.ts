import { it } from "@effect/vitest";
import { Turn } from "@rat-king/lexicon/turns";
import {
  FAILURE_MAX_BYTES,
  FAILURE_WITHHELD,
} from "@rat-king/ratking-client/failure-detail";
import { findSecret } from "@rat-king/ratking-client/secret-guard";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { turnEndings, turnFailed, turnOutcome } from "../src/turn-outcome.ts";

const Failure = Schema.Literals(["error", "length"]);

const ErrorMessage = Schema.UndefinedOr(
  Schema.Union([Schema.String, Schema.Null, Schema.Int])
);

const failed = (
  stopReason: typeof Failure.Type,
  errorMessage: typeof ErrorMessage.Type
) => {
  const outcome = turnOutcome([
    { errorMessage, role: "assistant", stopReason },
  ]);

  return outcome.state === "blocked" ? outcome.reason : "not a failure";
};

const credential = `ghp_${"a1B2".repeat(9)}`;

it.prop(
  "any error text becomes one bounded, control-free line that fits a turn record and passes the send guard",
  [
    Failure,
    Schema.String,
    Schema.Int.check(Schema.isBetween({ maximum: 300, minimum: 1 })),
  ],
  ([stopReason, text, times]) => {
    const reason = failed(
      stopReason,
      `\u001B[31mfailed\n${text.repeat(times)}\u0007`
    );

    expect(reason.startsWith(`${stopReason}: failed`)).toBe(true);
    expect(reason).not.toMatch(/\p{Cc}/u);
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(
      FAILURE_MAX_BYTES
    );

    const record = {
      $type: "sh.mschf.agentgraph.turn",
      agent: "fleet/worker",
      at: "2030-01-01T00:00:00Z",
      reason,
      session: "session",
      state: "blocked",
      turnId: "session:1",
      version: "0.1",
    };

    expect(
      Option.map(Schema.decodeUnknownOption(Turn)(record), turnFailed)
    ).toEqual(Option.some(true));
    expect(Option.isNone(findSecret({ record }))).toBe(true);
  }
);

it.prop(
  "a credential anywhere in the error text is withheld, and the failure is still reported",
  [Failure, Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 }))],
  ([stopReason, padding]) => {
    expect(
      failed(stopReason, `${"x ".repeat(padding)}${credential} refused`)
    ).toBe(`${stopReason}: ${FAILURE_WITHHELD}`);
  }
);

it.prop(
  "a credential split by terminal codes or invisible characters is withheld too",
  [
    Failure,
    Schema.Literals(["\u001B[31m", "\u0000", "\u200B", "\u202E"]),
    Schema.Int.check(Schema.isBetween({ maximum: 38, minimum: 1 })),
  ],
  ([stopReason, hidden, at]) => {
    const split = `${credential.slice(0, at)}${hidden}${credential.slice(at)}`;

    expect(failed(stopReason, `refused ${split}`)).toBe(
      `${stopReason}: ${FAILURE_WITHHELD}`
    );
  }
);

it.prop(
  "Muster's contract: a failure's reason starts with exactly `error: ` or `length: `, and only that marks a blocked turn as failed",
  [Failure, ErrorMessage, Schema.String],
  ([stopReason, text, other]) => {
    const prefix = { error: "error: ", length: "length: " }[stopReason];

    expect(failed(stopReason, text).slice(0, prefix.length)).toBe(prefix);
    expect(turnFailed({ reason: `${prefix}${other}`, state: "blocked" })).toBe(
      true
    );
    expect(turnFailed({ reason: `Pi ${other}`, state: "blocked" })).toBe(false);
    expect(turnFailed({ reason: `${stopReason}:x`, state: "blocked" })).toBe(
      false
    );
  }
);

it.prop(
  "a cut-off answer counts as its own failed ending only when queued input follows it",
  [Schema.Array(Schema.Literals(["user", "custom", "toolResult"]))],
  ([between]) => {
    const { earlier, last } = turnEndings([
      { role: "user" },
      { role: "assistant", stopReason: "length" },
      ...between.map((role) => ({ role })),
      { role: "assistant", stopReason: "stop" },
    ]);

    expect(earlier).toHaveLength(
      between.length > 0 && !between.includes("toolResult") ? 1 : 0
    );
    expect(last.state).toBe("done");
  }
);

it.prop(
  "a missing or malformed error text never hides the failure",
  [
    Failure,
    Schema.Union([
      Schema.Undefined,
      Schema.Null,
      Schema.Int,
      Schema.Literal(" "),
    ]),
  ],
  ([stopReason, text]) => {
    expect(failed(stopReason, text)).toBe(
      stopReason === "error"
        ? "error: Pi gave no error text"
        : "length: the reply hit the output limit"
    );
  }
);
