import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { leftLine } from "../src/retirement.ts";

const settings = {
  didTemplate: "did:web:{agent}.agents.example.invalid",
  reserved: { switchboard: { did: "did:web:fixed.example.invalid" } },
};

const senders = {
  "alpha/desk": "did:web:alpha.desk.agents.example.invalid",
  "did:web:elsewhere.invalid": "did:web:elsewhere.invalid",
  switchboard: "did:web:fixed.example.invalid",
};

it.prop(
  "the line names every listed sender, puts the rest under others, and says nothing was left only for a counted zero",
  {
    from: Schema.Array(
      Schema.Struct({
        count: Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 1 })),
        name: Schema.Literals([
          "alpha/desk",
          "switchboard",
          "did:web:elsewhere.invalid",
        ]),
      })
    ).check(Schema.isMaxLength(3)),
    others: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
  },
  ({ from, others }) => {
    let count = others;

    for (const entry of from) {
      count += entry.count;
    }

    const line = leftLine(settings, {
      unread: {
        count,
        from: from.map((entry) => ({
          count: entry.count,
          did: senders[entry.name],
        })),
      },
    });

    const parts = from.map((entry) => `${entry.count} from ${entry.name}`);
    const rest = others === 0 ? [] : [`${others} from others`];
    const noun = count === 1 ? "letter" : "letters";

    expect(line).toBe(
      count === 0
        ? "Nothing was left unread."
        : `${count} ${noun} left unread: ${[...parts, ...rest].join(", ")}.`
    );
    expect(leftLine(settings, {})).toBe("Unread letters couldn't be counted.");
  }
);
