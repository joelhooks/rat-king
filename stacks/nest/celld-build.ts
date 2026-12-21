import type { BinaryProps } from "../../packages/alchemy-nest/src/release.ts";

export const fleetCelldBuild = {
  buildCommand: "cargo build --locked --release -p celld --bin celld",
  package: "gzip -9 -n -k target/release/celld",
  source: "celld f5d68b4262ec15443c175eec83cd2347bd9e0a1a",
};

export const fleetCelldBinary = (home: string) =>
  ({
    asset: {
      format: "gz",
      memberSha256:
        "a4d3d9adbf229e9597e7b73c9449bd6fc1fdf48c3c028752214d855293d09fef",
    },
    hostSource: `${home}/.local/share/rat-king/artifacts/celld-f5d68b4-x86_64-unknown-linux-gnu.gz`,
    sha256: "ec9c40828416441ce7a07aacf27bf5f68cb6239277a8c53185dec66e8d7ea060",
    size: 25_231_470,
  }) satisfies Omit<BinaryProps, "path">;
