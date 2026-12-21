import type { BinaryProps } from "../../packages/alchemy-nest/src/release.ts";

export const fleetCelldBuild = {
  buildCommand: "cargo build --locked --release -p celld --bin celld",
  package: "gzip -9 -n -k target/release/celld",
  source: "celld 4a11f8c370671b59149bc624aaa70f8a07ed913d",
};

export const fleetCelldBinary = (home: string) =>
  ({
    asset: {
      format: "gz",
      memberSha256:
        "88520877b71c424781366e2c42100997657668d66968b9b5fa5f4b53f1e0cd87",
    },
    hostSource: `${home}/.local/share/rat-king/artifacts/celld-4a11f8c-x86_64-unknown-linux-gnu.gz`,
    sha256: "87e27f859e1921bebb2043cce3200d7127ce90e68623b4abf77451cefa47798f",
    size: 25_273_432,
  }) satisfies Omit<BinaryProps, "path">;
