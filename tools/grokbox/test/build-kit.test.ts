// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- Builds the real box kit twice with esbuild and runs its bundles under node.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { buildKit } from "../enrol/build-kit.ts";

const sha = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

it("the kit build is byte-reproducible, pins its own sha, and every bundled entry runs its main", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "grokbox-kit-"));

  try {
    const tarball = path.join(dir, "node.tar.gz");

    writeFileSync(tarball, "not a real node tarball");

    const first = await buildKit(path.join(dir, "a"), tarball);

    const second = await buildKit(path.join(dir, "b"), tarball);

    expect(second.kit).toBe(first.kit);
    expect(sha(path.join(dir, "a", "kit.tgz"))).toBe(first.kit);
    expect(first.node.sha256).toBe(sha(tarball));

    const tree = path.join(dir, "tree");

    mkdirSync(tree);

    const listed = spawnSync("tar", ["-tzf", path.join(dir, "a", "kit.tgz")], {
      encoding: "utf-8",
    });

    expect(listed.stdout.trim().split("\n").toSorted()).toEqual([
      "box.mjs",
      "ratking-mcp.mjs",
      "ratking.mjs",
      "secrets.mjs",
    ]);

    expect(
      spawnSync("tar", ["-xzf", path.join(dir, "a", "kit.tgz"), "-C", tree])
        .status
    ).toBe(0);

    const run = (file: string, args: readonly string[]) =>
      spawnSync(process.execPath, [path.join(tree, file), ...args], {
        encoding: "utf-8",
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
        timeout: 30_000,
      });

    const mcp = run("ratking-mcp.mjs", []);

    expect(mcp.status).toBe(2);
    expect(mcp.stderr).toContain('"failed":"Usage"');

    const box = run("box.mjs", []);

    expect(box.status).toBe(1);
    expect(box.stdout).toMatch(/^failed: usage: box\.mjs rebuild /u);

    const cli = run("ratking.mjs", ["--help"]);

    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("ratking");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 120_000);
