import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { stopReason } from "../src/turn-record.ts";

const terminal = Schema.Literals(["stop", "aborted", "error", "length"]);

it.prop(
  "turn reporting selects the latest valid assistant stop, not an earlier stop or later malformed message",
  [terminal, terminal, Schema.Int],
  ([previous, recent, malformed]) => {
    expect(
      stopReason([
        { role: "assistant", stopReason: previous },
        { role: "assistant", stopReason: recent },
        { role: "user", stopReason: "aborted" },
        { role: "assistant", stopReason: malformed },
      ])
    ).toBe(recent);
  }
);

it.prop(
  "a tool-only assistant stop does not inherit a prior terminal failure",
  [Schema.Literals(["aborted", "error", "length"])],
  ([prior]) => {
    expect(
      stopReason([
        { role: "assistant", stopReason: prior },
        { role: "assistant", stopReason: "toolUse" },
      ])
    ).toBe("stop");
  }
);
