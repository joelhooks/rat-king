// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off globalFetch:off -- Operator build script: bundles the box kit with pinned esbuild and pins it by sha256.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const repo = fileURLToPath(new URL("../../..", import.meta.url));

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const run = (command: string, args: readonly string[], cwd = repo) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf-8" });

  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  }

  return result.stdout;
};

const entries = {
  "box.mjs": "tools/grokbox/enrol/box-entry.ts",
  "ratking-mcp.mjs": "apps/ratking-mcp/bin/ratking-mcp.ts",
  "ratking.mjs": "apps/ratking-cli/bin/ratking.ts",
  "secrets.mjs": "tools/grokbox/secrets.mjs",
};

const nodeTarball = async (out: string, version: string, supplied?: string) => {
  const name = `node-v${version}-linux-x64.tar.gz`;

  const file = path.join(out, name);

  if (supplied === undefined) {
    const base = `https://nodejs.org/dist/v${version}`;

    const sumsResponse = await fetch(`${base}/SHASUMS256.txt`);

    const sums = await sumsResponse.text();

    const expected = sums
      .split("\n")
      .find((line) => line.endsWith(`  ${name}`))
      ?.split(" ")[0];

    const tarball = await fetch(`${base}/${name}`);

    const bytes = new Uint8Array(await tarball.arrayBuffer());

    if (expected === undefined || sha256(bytes) !== expected) {
      throw new Error(`${name} does not match nodejs.org SHASUMS256.txt`);
    }

    writeFileSync(file, bytes);
  } else {
    writeFileSync(file, readFileSync(supplied));
  }

  return { sha256: sha256(readFileSync(file)), tarball: name, version };
};

export const buildKit = async (out: string, supplied?: string) => {
  mkdirSync(out, { recursive: true });

  const tree = mkdtempSync(path.join(out, ".tree-"));

  await Promise.all(
    Object.entries(entries).map(
      async ([file, entry]) =>
        await build({
          banner: {
            js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
          },
          bundle: true,
          define: { "import.meta.main": "false" },
          entryPoints: [path.join(repo, entry)],
          format: "esm",
          legalComments: "none",
          logLevel: "warning",
          outfile: path.join(tree, file),
          platform: "node",
          target: "node24",
        })
    )
  );

  const kit = path.join(out, "kit.tgz");

  run("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-C",
    tree,
    "-cf",
    path.join(out, "kit.tar"),
    ...Object.keys(entries),
  ]);

  run("gzip", ["-n", "-f", "-9", path.join(out, "kit.tar")]);

  run("mv", [path.join(out, "kit.tar.gz"), kit]);

  rmSync(tree, { recursive: true });

  const manifest = {
    commit: run("git", ["rev-parse", "HEAD"]).trim(),
    dirty:
      run("git", ["status", "--porcelain", "--untracked-files=no"]).trim()
        .length > 0,
    kit: sha256(readFileSync(kit)),
    node: await nodeTarball(out, process.versions.node, supplied),
  };

  writeFileSync(
    path.join(out, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`
  );

  return manifest;
};

const [out, flag, supplied] = process.argv.slice(2);

if (process.argv[1] === import.meta.filename) {
  if (
    out === undefined ||
    (flag !== undefined &&
      (flag !== "--node-tarball" ||
        supplied === undefined ||
        !existsSync(supplied)))
  ) {
    process.stderr.write(
      "usage: node tools/grokbox/enrol/build-kit.ts <out-dir> [--node-tarball <file>]\n"
    );

    process.exitCode = 2;
  } else {
    process.stdout.write(
      `${JSON.stringify(await buildKit(path.resolve(out), supplied))}\n`
    );
  }
}
