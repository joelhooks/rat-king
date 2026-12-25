import { Effect, Predicate } from "effect";

import { failure } from "./failure.ts";

const mustEscape = (name: string) => JSON.stringify(name) !== `"${name}"`;

interface Step {
  readonly from: Step | undefined;
  readonly index: number;
  readonly value: object;
}

const position = (from: Step, last: number) => {
  const path = [last];

  for (
    let step: Step | undefined = from;
    step?.from !== undefined;
    step = step.from
  ) {
    path.push(step.index);
  }

  return path.toReversed().join(".").slice(0, 60);
};

export const jsonBody = Effect.fn("Mailbox.jsonBody")(function* jsonBody(
  request: Request
) {
  const body: unknown = yield* Effect.tryPromise({
    catch: () => failure("InvalidRequest"),
    try: request.json.bind(request),
  });

  const waiting: Step[] = Predicate.isObjectOrArray(body)
    ? [{ from: undefined, index: 0, value: body }]
    : [];

  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const names = Array.isArray(next.value) ? null : Object.keys(next.value);

    const values: readonly unknown[] = Array.isArray(next.value)
      ? next.value
      : Object.values(next.value);

    let index = 0;

    for (const value of values) {
      const name = names?.[index];
      index += 1;

      if (name !== undefined && mustEscape(name)) {
        return yield* failure(
          "InvalidRequest",
          400,
          `Field name at position ${position(next, index)} contains a character JSON must escape`
        );
      }

      if (Predicate.isObjectOrArray(value)) {
        waiting.push({ from: next, index, value });
      }
    }
  }

  return body;
});
