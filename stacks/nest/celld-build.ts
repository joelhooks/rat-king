import type { BinaryProps } from "../../packages/alchemy-nest/src/release.ts";

export const fleetCelldBuild = {
  buildCommand: "cargo build --locked --release -p celld --bin celld",
  package: "gzip -9 -n -k target/release/celld",
  source: "celld e4b01d32f49a2de091d3af8815e53a477910d9e3",
};

export const fleetCelldBinary = (home: string) =>
  ({
    asset: {
      format: "gz",
      memberSha256:
        "82be451018cfe29e47b0b2a4447671ea92864c7a9607760ed7fc047935abbc6a",
    },
    hostSource: `${home}/.local/share/rat-king/artifacts/celld-e4b01d3-x86_64-unknown-linux-gnu.gz`,
    sha256: "7eaa821e8b4dd1f9db41d0cd4e901544eb70611f0c49096fe676e9d790d24689",
    size: 25_354_066,
  }) satisfies Omit<BinaryProps, "path">;
