import { it } from "@effect/vitest";

import {
  diagnostics,
  fragments as fragmentRuns,
  spelling,
} from "./lint-fixture.ts";

const category = "anti-slop";

const fragments = { ...fragmentRuns, timeout: 30_000 };

it.effect.prop(
  "no-array-filter-map flags adjacent eager filter and map passes",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-array-filter-map",
      `const items${suffix} = [1, 2]; export const result${suffix} =${gap}items${suffix}.filter(x => x > 1)${gap}.map(x => x + 1);`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-array-filter-map leaves iterator filter and map passes alone",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-array-filter-map",
      `const items${suffix} = [1, 2]; export const result${suffix} =${gap}items${suffix}.values().filter(x => x > 1)${gap}.map(x => x + 1).toArray();`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-chained-type-assertions flags recasting through unknown",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-chained-type-assertions",
      `export const result${suffix} =${gap}(1 as unknown) as string;`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-chained-type-assertions leaves ordinary single assertions to the safety-comment rule",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-chained-type-assertions",
      `export const result${suffix} =${gap}1 as number;`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-conditional-empty-object-spread flags omission disguised as an empty object spread",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-conditional-empty-object-spread",
      `export const result${suffix} = (enabled: boolean) => ({ ...(enabled${gap}? { value: ${suffix} } : {}) });`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-conditional-empty-object-spread allows selecting between two meaningful object alternatives",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-conditional-empty-object-spread",
      `export const result${suffix} = (enabled: boolean) => ({ ...(enabled${gap}? { value: ${suffix} } : { value: 0 }) });`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-known-value-widening flags hiding an initialized object behind unknown",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-known-value-widening",
      `export const result${suffix}: unknown${gap} = { value: ${suffix} };`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-known-value-widening allows preserving the type of an initialized object",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-known-value-widening",
      `export const result${suffix} =${gap}{ value: ${suffix} };`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-module-mocking recognizes a renamed Vitest module-mock binding",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-module-mocking",
      `import { vi as harness${suffix} } from 'vitest'; harness${suffix}${gap}.mock('./dep');`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-module-mocking does not mistake the mock method of an owned object for Vitest",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-module-mocking",
      `const vi = { mock: () => ${suffix} }; export const result${suffix} =${gap}vi.mock();`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-object-parameters flags broad object at a function boundary",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-object-parameters",
      `export function parse${suffix}(value:${gap}object) { return value; }`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-object-parameters accepts named owner types",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-object-parameters",
      `interface Value${suffix} { code: number } export function parse${suffix}(value:${gap}Value${suffix}) { return value.code; }`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-reduce-accumulator-copy flags rebuilding an array accumulator on each iteration",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reduce-accumulator-copy",
      `export const values${suffix} = [1, 2].reduce((result, x) => result.concat(${gap}x), [] as number[]);`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-reduce-accumulator-copy allows a reducer to mutate and return its own accumulator",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reduce-accumulator-copy",
      `export const values${suffix} = [1, 2].reduce((result, x) => { result.push(x);${gap}return result; }, [] as number[]);`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-reflect-apply flags global reflective method dispatch",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reflect-apply",
      `export const result${suffix} =${gap}Reflect.apply(String, undefined, [${suffix}]);`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-reflect-apply allows direct calls",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reflect-apply",
      `export const result${suffix} =${gap}String(${suffix});`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-reflect-get flags reflective reads of named fields",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reflect-get",
      `const data${suffix} = { value: ${suffix} }; export const result${suffix} =${gap}Reflect.get(data${suffix}, 'value');`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-reflect-get allows typed field access",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-reflect-get",
      `const data${suffix} = { value: ${suffix} }; export const result${suffix} =${gap}data${suffix}.value;`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-runtime-typeof flags ad hoc type checks in ordinary function bodies",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-runtime-typeof",
      `export function parse${suffix}(x: unknown) { const numeric =${gap}typeof x === 'number'; return numeric; }`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-runtime-typeof allows existence probes for optional globals",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-runtime-typeof",
      `export function present${suffix}() { const available =${gap}typeof document !== 'undefined'; return available; }`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-shape-in-symbol-names flags a forbidden name fragment even when suffixed",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-shape-in-symbol-names",
      `export const recordShape${suffix} =${gap}1;`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-shape-in-symbol-names ignores an externally owned member name",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-shape-in-symbol-names",
      `export const record${suffix} = source${gap}.dataShape;`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-unknown-parameters flags unknown parameters outside a parsing boundary exemption",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-parameters",
      `export function parse${suffix}(raw:${gap}unknown) { return raw; }`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-unknown-parameters allows explicitly untrusted cause parameters",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-parameters",
      `export function parse${suffix}(cause:${gap}unknown) { return cause; }`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-unknown-returns flags an opaque async return contract",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-returns",
      `export async function parse${suffix}():${gap}Promise<unknown> { return ${suffix}; }`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-unknown-returns allows a named async return contract",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-returns",
      `export async function parse${suffix}():${gap}Promise<number> { return ${suffix}; }`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-unknown-type-aliases flags a union that silently absorbs all alternatives into unknown",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-type-aliases",
      `export type Value${suffix} =${gap}number | unknown;`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-unknown-type-aliases allows a finite union behind an alias",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unknown-type-aliases",
      `export type Value${suffix} =${gap}number | null;`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-unsafe-dictionary-type flags dictionaries with no evidence about values",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unsafe-dictionary-type",
      `export type Values${suffix} =${gap}Record<string, unknown>;`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-unsafe-dictionary-type allows dictionaries with a constrained value contract",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-unsafe-dictionary-type",
      `export type Values${suffix} =${gap}Record<string, number>;`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-widen-then-assert flags locals that erase then recreate known type evidence",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-widen-then-assert",
      `export function get${suffix}() { const stored: unknown =${gap}{ count: ${suffix} }; return stored as { count: number }; }`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-widen-then-assert does not blame a checked boundary input for widening a local",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-widen-then-assert",
      `export function get${suffix}(stored:${gap}unknown) { return stored as { count: number }; }`,
      0
    ),
  fragments
);

it.effect.prop(
  "require-readable-spacing flags adjacent top-level declarations with no blank line",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "require-readable-spacing",
      `export const left${suffix} =${gap}1;
export const right${suffix} =${gap}2;`,
      1
    ),
  fragments
);

it.effect.prop(
  "require-readable-spacing keeps adjacent one-line local bindings grouped",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "require-readable-spacing",
      `export function compute${suffix}${gap}() {
  const left = 1;
  const right = 2;

  return left + right;
}`,
      0
    ),
  fragments
);

it.effect.prop(
  "require-safety-comment-for-type-assertion flags assertions without stated evidence",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "require-safety-comment-for-type-assertion",
      `export const output${suffix} =${gap}fromInput as number;`,
      1
    ),
  fragments
);

it.effect.prop(
  "require-safety-comment-for-type-assertion allows an assertion with an adjacent concrete safety invariant",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "require-safety-comment-for-type-assertion",
      `// SAFETY: input was checked against the numeric contract upstream.
export const output${suffix} =${gap}fromInput as number;`,
      0
    ),
  fragments
);
