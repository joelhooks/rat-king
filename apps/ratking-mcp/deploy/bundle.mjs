import { mkdirSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { revision } from "../bin/revision.mjs";

const source = revision();

const directory = new URL("../dist/", import.meta.url);

const temporary = new URL(`.t3-${process.pid}.mjs`, directory);

mkdirSync(directory, { recursive: true });

try {
  await build({
    banner: {
      js: `const __ratkingSource = "${source}";
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);
if (new URL(import.meta.url).searchParams.get("source") !== __ratkingSource) throw new Error("T3 bundle revision mismatch");`,
    },
    bundle: true,
    entryPoints: [fileURLToPath(new URL("../bin/serve.ts", import.meta.url))],
    format: "esm",
    legalComments: "eof",
    outfile: fileURLToPath(temporary),
    platform: "node",
    target: "node24",
    treeShaking: true,
  });

  if (revision() !== source) {
    throw new Error(
      "Checkout changed while bundling T3. Rebuild after the update."
    );
  }

  renameSync(temporary, new URL("t3.mjs", directory));
} finally {
  rmSync(temporary, { force: true });
}
