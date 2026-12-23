import type { TurnValue } from "@rat-king/lexicon/turns";
import { failureDetail } from "@rat-king/ratking-client/failure-detail";
import { Schema } from "effect";

import { oneLine } from "./ui/text.ts";

export interface TurnEndings {
  readonly earlier: readonly TurnOutcome[];
  readonly last: TurnOutcome;
}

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
        line:
          oneLine(raw)
            .replaceAll(/\p{Cf}/gu, "")
            .trim() || FALLBACK[label],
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

const Role = Schema.Struct({ role: Schema.String });

const queuedNext = (roles: readonly (string | undefined)[], index: number) => {
  const rest = roles.slice(index + 1);
  const next = rest.indexOf("assistant");
  const between = next === -1 ? [] : rest.slice(0, next);

  return (
    !between.includes("toolResult") &&
    (between.includes("user") || between.includes("custom"))
  );
};

export const turnEndings = (messages: readonly unknown[]): TurnEndings => {
  const roles = messages.map((message) =>
    Schema.is(Role)(message) ? message.role : undefined
  );

  return {
    earlier: messages.flatMap((message, index) => {
      const outcome = turnOutcome([message]);

      return outcome.state === "blocked" && queuedNext(roles, index)
        ? [outcome]
        : [];
    }),
    last: turnOutcome(messages),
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
