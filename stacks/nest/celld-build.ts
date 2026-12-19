import type { BinaryProps } from "../../packages/alchemy-nest/src/release.ts";

export const fleetCelldBuild = {
  buildCommand: "cargo build --locked --release -p celld --bin celld",
  package: "gzip -9 -n -k target/release/celld",
  source: "celld eae18dc61150fb6a0f92a678a2647240121c325d",
};

export const fleetCelldBinary = (home: string) =>
  ({
    asset: {
      format: "gz",
      memberSha256:
        "7fcb550be3675f6dfea732bce7b545386fc1b964573f938cd36a6e5560a6c6e0",
    },
    hostSource: `${home}/.local/share/rat-king/artifacts/celld-eae18dc-x86_64-unknown-linux-gnu.gz`,
    sha256: "9c030ebd0360b81bf4e80c2edc1fe7be3c73d04ba3c12ea54cc9c46d0d050864",
    size: 25_160_113,
  }) satisfies Omit<BinaryProps, "path">;
