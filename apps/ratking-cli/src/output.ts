import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { faulted, promptText } from "./faults.ts";
import type { Fault, Ground } from "./faults.ts";
import { failureNotice } from "./render.ts";

export interface Report {
  readonly document: object;
  readonly lines: readonly string[];
}

export const withField = <B extends object, K extends string, V>(
  base: B,
  key: K,
  value: V | undefined
): B & Partial<Record<K, V>> => {
  const out: B & Partial<Record<K, V>> = { ...base };

  if (value !== undefined) {
    Object.assign(out, { [key]: value });
  }

  return out;
};

export interface ResultFields {
  readonly command: string;
  readonly error?: unknown;
}

export const JsonResult = Context.Reference<
  (fields: ResultFields, ok: boolean) => Effect.Effect<void>
>("ratking-cli/JsonResult", {
  defaultValue:
    () =>
    ({ command, ...fields }, ok) =>
      Console.log(
        JSON.stringify(
          ok ? { command, ok, ...fields } : { command, ...fields, ok }
        )
      ),
});

export const emit = (json: boolean, command: string, report: Report) =>
  json
    ? JsonResult.use((write) => write({ command, ...report.document }, true))
    : Console.log(report.lines.join("\n"));

export const refuse = Effect.fn("RatkingCli.refuse")(function* refuse(
  json: boolean,
  command: string,
  ground: Ground,
  fault: Fault
) {
  const { code, prompt: rendered } = faulted(fault, ground);

  const prompt = {
    ...rendered,
    fix: ground.recovery ?? rendered.fix,
    tag:
      ground.thread === true && rendered.tag === "Usage"
        ? "T3CommandRefused"
        : rendered.tag,
  };

  const desk = Predicate.isTagged(fault, "NotDelivered")
    ? fault.desk
    : undefined;

  if (json) {
    yield* JsonResult.use((write) =>
      write({ command, error: withField(prompt, "desk", desk) }, false)
    );
  }

  const hint = failureNotice(
    command,
    prompt.tag,
    prompt.why,
    yield* Clock.currentTimeMillis
  );

  yield* Console.error([promptText(prompt), ...hint].join("\n"));

  yield* Effect.sync(() => {
    process.exitCode =
      ground.thread === true &&
      code === 2 &&
      !Predicate.isTagged(fault, "Usage")
        ? 1
        : code;
  });
});
