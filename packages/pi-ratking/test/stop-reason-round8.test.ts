import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { turnOutcome } from "../src/turn-outcome.ts";

const terminal = Schema.Literals(["stop", "aborted", "error", "length"]);

it.prop(
  "turn reporting selects the latest valid assistant stop, not an earlier stop or later malformed message",
  [terminal, terminal, Schema.Int],
  ([previous, recent, malformed]) => {
    expect(
      turnOutcome([
        { role: "assistant", stopReason: previous },
        { role: "assistant", stopReason: recent },
        { role: "user", stopReason: "aborted" },
        { role: "assistant", stopReason: malformed },
      ])
    ).toEqual(turnOutcome([{ role: "assistant", stopReason: recent }]));
  }
);

it.prop(
  "a tool-only assistant stop does not inherit a prior terminal failure",
  [Schema.Literals(["aborted", "error", "length"])],
  ([prior]) => {
    expect(
      turnOutcome([
        { role: "assistant", stopReason: prior },
        { role: "assistant", stopReason: "toolUse" },
      ])
    ).toEqual({ state: "done", stopReason: "stop" });
  }
);
