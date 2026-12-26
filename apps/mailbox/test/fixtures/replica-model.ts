import { expect } from "@effect/vitest";
import { Effect, flow, Schema } from "effect";
import { asyncModelRun } from "fast-check";

import { textDigest } from "../../../../packages/alchemy-nest/src/files.ts";
import { pendingKey } from "../../src/replica.ts";

const mark = (value: number) =>
  `0000000000000001:${value.toString(16).padStart(16, "0")}`;

const version = Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 }));

const Tokens = Schema.Array(
  Schema.Struct({
    exp: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 1 })),
    jti: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 })),
  })
).check(Schema.isMaxLength(6));

export const History = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      from: version,
      kind: Schema.Literals(["seed", "delta", "repeat", "conflict"]),
      to: version,
    })
  ).check(Schema.isMaxLength(20)),
  versions: Schema.Array(Tokens).check(
    Schema.isMinLength(6),
    Schema.isMaxLength(6)
  ),
});

type Row = readonly [number, string, string, number];

interface Cut {
  readonly previous: string | null;
  readonly removed: readonly Row[];
  readonly rows: readonly Row[];
  readonly to: number;
}

interface Model {
  held: Cut | undefined;
  rows: readonly Row[];
}

const Reply = Schema.Struct({
  applied: Schema.Int,
  failed: Schema.Int,
  rows: Schema.Array(
    Schema.Tuple([Schema.Int, Schema.String, Schema.String, Schema.Int])
  ),
});

const without = (rows: readonly Row[], other: readonly Row[]) =>
  rows.filter(
    (row) => !other.some((held) => held.join("\n") === row.join("\n"))
  );

const deliver = Effect.fn("Model.deliver")(function* deliver(
  origin: string,
  name: string,
  cut: Cut
) {
  const { previous, removed, rows, to } = cut;

  const snapshot = {
    binding: "AUTH_TOKENS",
    data: {
      tokens: { columns: ["rowid", "issuer", "jti", "exp"], removed, rows },
      tokens_by_expiry: {
        columns: ["rowid", "place", "issuer", "jti"],
        removed: [],
        rows: [],
      },
    },
    name,
    previous,
    watermark: mark(to),
  } as const;

  const body = JSON.stringify(snapshot);
  const digest = textDigest(body);

  const response = yield* Effect.promise(
    fetch.bind(globalThis, `${origin}/tokens`, {
      body: JSON.stringify({
        name,
        objects: {
          [pendingKey(snapshot)]: JSON.stringify({ body, digest, sampled: 1 }),
        },
        probe: "model",
      }),
      method: "POST",
    })
  );

  expect(response.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(Reply)(
    yield* Effect.promise(response.json.bind(response))
  );
});

const outcome = (model: Model, cut: Cut) => {
  const head = model.held?.to ?? -1;

  if (cut.to < head) {
    return "ignored";
  }

  if (cut.to === head) {
    return JSON.stringify(cut) === JSON.stringify(model.held)
      ? "ignored"
      : "refused";
  }

  return cut.previous === null || cut.previous === mark(head)
    ? "applied"
    : "refused";
};

export const exerciseModel = (
  origin: string,
  name: string,
  { steps, versions }: typeof History.Type
) => {
  const states = versions.map((tokens) =>
    [...new Map(tokens.map(({ exp, jti }) => [jti, exp]))]
      .toSorted(([a], [b]) => b - a)
      .map(([jti, exp]): Row => [9 - jti, "fixture", `t${jti}`, exp])
  );

  const state = (index: number) => states[index] ?? [];

  const commands = steps.map(({ from, kind, to }) => {
    const seed: Cut = { previous: null, removed: [], rows: state(to), to };

    const choose = (model: Readonly<Model>): Cut | undefined => {
      if (kind === "seed") {
        return seed;
      }

      if (kind === "delta") {
        return from < to
          ? {
              previous: mark(from),
              removed: without(state(from), state(to)),
              rows: without(state(to), state(from)),
              to,
            }
          : undefined;
      }

      return kind === "repeat" || model.held === undefined
        ? model.held
        : {
            ...model.held,
            rows: [...model.held.rows, [10, "fixture", "forged", 1]],
          };
    };

    return {
      check: (model: Readonly<Model>) => choose(model) !== undefined,
      run: flow(
        (model: Model) =>
          Effect.gen(function* apply() {
            const cut = choose(model) ?? seed;
            const expected = outcome(model, cut);
            const reply = yield* deliver(origin, name, cut);

            if (expected === "applied") {
              model.held = cut;
              model.rows = state(cut.to);
            }

            expect(reply).toEqual({
              applied: expected === "applied" ? 1 : 0,
              failed: expected === "refused" ? 1 : 0,
              rows: model.rows,
            });
          }),
        Effect.runPromise
      ),
      toString: () => `${kind} ${from} to ${to}`,
    };
  });

  return Effect.promise(
    asyncModelRun.bind(
      null,
      () => ({ model: { held: undefined, rows: [] }, real: origin }),
      commands
    )
  );
};
