import type { BinaryProps } from "../../packages/alchemy-nest/src/release.ts";

export const fleetCelldBuild = {
  buildCommand: "cargo build --locked --release -p celld --bin celld",
  package: "gzip -9 -n -k target/release/celld",
  source: "celld 82b3b3841eb54a6780764b4b065294e2938f2987",
};

export const fleetCelldBinary = (home: string) =>
  ({
    asset: {
      format: "gz",
      memberSha256:
        "d3abab6bf479352d55fbce92088e8065ec402ecdc364009cbfa41e4dd939b1d7",
    },
    hostSource: `${home}/.local/share/rat-king/artifacts/celld-82b3b38-x86_64-unknown-linux-gnu.gz`,
    sha256: "dc4568738caaa33eff0785cccc53b56b832b9bff73d4aaccf7f7a34b27113260",
    size: 25_345_650,
  }) satisfies Omit<BinaryProps, "path">;
