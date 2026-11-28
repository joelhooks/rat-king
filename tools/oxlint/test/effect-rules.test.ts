import { it } from "@effect/vitest";

import {
  diagnostics,
  fragments as fragmentRuns,
  spelling,
} from "./lint-fixture.ts";

const category = "anti-slop-effect";

const fragments = { ...fragmentRuns, timeout: 30_000 };

it.effect.prop(
  "no-manual-effect-error-tag flags broad Effect catch handlers that switch on errors",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-effect-error-tag",
      `export const recover${suffix} = Effect.catchAll(job, failure => failure._tag${gap}=== 'Missing' ? repaired : job);`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-manual-effect-error-tag leaves structured tagged recovery alone",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-effect-error-tag",
      `export const recover${suffix} = Effect.catchTag(job, 'Missing', failure =>${gap}repaired);`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-manual-tag-comparison flags manual discriminant comparisons",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-tag-comparison",
      `export const valid${suffix} = result._tag${gap}=== 'Accepted';`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-manual-tag-comparison allows Predicate-based discriminant selection",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-tag-comparison",
      `export const valid${suffix} = Predicate.isTagged(result,${gap}'Accepted');`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-manual-tagged-construction flags hand-built typed variants",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-tagged-construction",
      `export const result${suffix} =${gap}{ _tag: 'Accepted', value: ${suffix} };`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-manual-tagged-construction leaves Match pattern literals alone",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-manual-tagged-construction",
      `export const result${suffix} = Match.when({ _tag:${gap}'Accepted' }, x => x);`,
      0
    ),
  fragments
);

it.effect.prop(
  "no-service-constructor-imports flags importing a local constructor under an alias",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-service-constructor-imports",
      `import { makeReader as helper${suffix} }${gap}from './reader';`,
      1
    ),
  fragments
);

it.effect.prop(
  "no-service-constructor-imports allows the identical import in a test file",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "no-service-constructor-imports",
      `import { makeReader as helper${suffix} }${gap}from './reader';`,
      0,
      "fixture.test.ts"
    ),
  fragments
);

it.effect.prop(
  "prefer-effect-match flags chained equality ternaries over one value",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "prefer-effect-match",
      `export const rank${suffix} = rank${gap}=== 'minimum' ? 1 : rank${gap}=== 'maximum' ? ${suffix} : 0;`,
      1
    ),
  fragments
);

it.effect.prop(
  "prefer-effect-match does not flag decisions over independent operands",
  [spelling],
  ([{ gap, suffix }]) =>
    diagnostics(
      category,
      "prefer-effect-match",
      `export const rank${suffix} = rank${gap}=== 'minimum' ? 1 : limit${gap}=== 'maximum' ? ${suffix} : 0;`,
      0
    ),
  fragments
);
