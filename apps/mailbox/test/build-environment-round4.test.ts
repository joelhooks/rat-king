import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { hasOnlyBuildEnvironment } from "../../../stacks/nest/ship-build.ts";

const allowed = Schema.Literals([
  "CI",
  "COREPACK_HOME",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_VALUE_0",
  "GIT_NO_LAZY_FETCH",
  "GIT_OPTIONAL_LOCKS",
  "GIT_TERMINAL_PROMPT",
  "HOME",
  "NPM_CONFIG_GLOBALCONFIG",
  "NPM_CONFIG_USERCONFIG",
  "PATH",
  "PNPM_HOME",
  "TMPDIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
]);

const platform = Schema.Literals(["linux", "darwin", "win32", "freebsd"]);

const value = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

it.prop(
  "the clean build predicate admits arbitrary subsets of the declared portable inputs",
  [Schema.Array(allowed), platform, value],
  ([names, os, n]) => {
    expect(
      hasOnlyBuildEnvironment(
        Object.fromEntries(names.map((name) => [name, `fixture-${n}`])),
        os
      )
    ).toBe(true);
  }
);

it.prop(
  "portable build input names are exact, not wildcard prefixes",
  [allowed, value, platform],
  ([key, n, os]) => {
    expect(
      hasOnlyBuildEnvironment(
        { [key]: "permitted", [`${key}_EXTRA_${n}`]: "additional" },
        os
      )
    ).toBe(false);
  }
);

it.prop(
  "a present but undefined unapproved input is still outside the build contract",
  [value, platform],
  ([n, os]) => {
    expect(
      hasOnlyBuildEnvironment({ [`UNLISTED_INPUT_${n}`]: undefined }, os)
    ).toBe(false);
  }
);

it.prop(
  "case changes are not aliases for the portable input names",
  [allowed, platform, value],
  ([key, os, n]) => {
    expect(
      hasOnlyBuildEnvironment({ [key.toLowerCase()]: `fixture-${n}` }, os)
    ).toBe(false);
  }
);
