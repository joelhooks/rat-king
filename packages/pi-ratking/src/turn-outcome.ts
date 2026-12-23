import type { TurnValue } from "@rat-king/lexicon/turns";
import { failureDetail } from "@rat-king/ratking-client/failure-detail";
import { Schema } from "effect";

import { oneLine } from "./ui/text.ts";

export type TurnOutcome =
  | { readonly reason: string; readonly state: "blocked" }
  | { readonly state: "done"; readonly stopReason: "stop" | "aborted" };

const FALLBACK = {
  error: "Pi gave no error text",
  length: "the reply hit the output limit",
};

const Assistant = Schema.Struct({
  errorMessage: Schema.optional(Schema.Unknown),
  role: Schema.Literal("assistant"),
  stopReason: Schema.Literals([
    "stop",
    "aborted",
    "error",
    "length",
    "toolUse",
  ]),
});

export const turnOutcome = (messages: readonly unknown[]): TurnOutcome => {
  const last = messages.findLast(Schema.is(Assistant));

  if (last?.stopReason === "error" || last?.stopReason === "length") {
    const label = last.stopReason;

    const raw = Schema.is(Schema.String)(last.errorMessage)
      ? last.errorMessage
      : "";

    return {
      reason: failureDetail({
        label,
        line: oneLine(raw) || FALLBACK[label],
        raw,
      }),
      state: "blocked",
    };
  }

  return {
    state: "done",
    stopReason: last?.stopReason === "aborted" ? "aborted" : "stop",
  };
};

export const turnFailed = ({
  reason,
  state,
  stopReason,
}: Pick<TurnValue, "reason" | "state" | "stopReason">): boolean =>
  stopReason === "error" ||
  stopReason === "length" ||
  (state === "blocked" && /^(?:error|length): /u.test(reason ?? ""));
