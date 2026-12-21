import * as Output from "alchemy/Output";
import { Config, Effect, Option, Schema } from "effect";

import type { BucketOutput } from "../../packages/alchemy-nest/src/object-store.ts";
import {
  RemoteFile,
  SystemdUnit,
} from "../../packages/alchemy-nest/src/providers.ts";
import type { UnitProps } from "../../packages/alchemy-nest/src/systemd.ts";
import { quote } from "./backup-units.ts";
import { configureFsync, mirrorRunner } from "./storage-scripts.ts";

const MirrorMode = Schema.Literals(["seed", "resume"]);

const python = (source: string) =>
  `/usr/bin/python3 -c ${quote(`exec(${JSON.stringify(source)})`)}`;

const storageUnit = (
  home: string,
  store: string,
  name: string,
  ready: string,
  lines: readonly (readonly [string, string])[]
): UnitProps => ({
  home,
  name: `rat-king-${name}.service`,
  restartOn: [ready],
  scope: "user",
  sections: [
    {
      lines: [
        ["After", store],
        ["Wants", store],
        ["PartOf", store],
      ],
      name: "Unit",
    },
    {
      lines: [["UMask", "0077"], ["Slice", "rat-king.slice"], ...lines],
      name: "Service",
    },
    { lines: [["WantedBy", `default.target ${store}`]], name: "Install" },
  ],
});

export const storageDurability = Effect.fn("Nest.storageDurability")(
  function* storageDurability(
    home: string,
    bucket: BucketOutput,
    root: string
  ) {
    const fsync = yield* Config.option(Config.Boolean("RAT_KING_BUCKET_FSYNC"));

    const mirror = yield* Config.option(
      Config.schema(MirrorMode, "RAT_KING_CELLS_MIRROR")
    );

    const { ports, storeUnit } = bucket.layout;
    const filer = `127.0.0.1:${ports.filer}`;
    const master = `127.0.0.1:${ports.master}`;

    if (Option.isSome(fsync)) {
      yield* SystemdUnit(
        "bucket-fsync",
        Output.all(bucket.bin, bucket.bucketName, bucket.configuration).pipe(
          Output.map(([bin, name, cwd]) =>
            storageUnit(home, storeUnit, "bucket-fsync", name, [
              ["Type", "oneshot"],
              ["WorkingDirectory", cwd],
              ["Restart", "on-failure"],
              ["RestartSec", "15s"],
              ["TimeoutStartSec", "3min"],
              ["RemainAfterExit", "yes"],
              [
                "ExecStart",
                `${python(configureFsync)} ${quote(`${bin}/weed`)} ${master} ${filer} ${quote(name)} ${String(fsync.value)}`,
              ],
            ])
          )
        )
      );
    }

    if (Option.isSome(mirror)) {
      const target = yield* Config.NonEmptyString("RAT_KING_MIRROR_ROOT");

      const settings = yield* RemoteFile("cells-mirror-config", {
        content: bucket.bucketName.pipe(
          Output.map(
            (name) =>
              `[sink]\nlocal = { enabled = true, directory = ${JSON.stringify(`/proc/self/fd/9/${name}`)}, is_incremental = false }\n`
          )
        ),
        mode: 0o600,
        path: Output.interpolate`${bucket.configuration}/replication.toml`,
      });

      yield* SystemdUnit(
        "cells-mirror",
        Output.all(
          bucket.bin,
          bucket.bucketName,
          bucket.configuration,
          settings.sha256
        ).pipe(
          Output.map(([bin, name, cwd, ready]) =>
            storageUnit(home, storeUnit, "cells-mirror", ready, [
              ["WorkingDirectory", cwd],
              [
                "ExecStart",
                `${python(mirrorRunner)} ${quote(`${bin}/weed`)} ${filer} ${quote(name)} ${mirror.value} ${quote(root)} ${quote(target)}`,
              ],
              ["Restart", "always"],
              ["RestartSec", "30s"],
              ["MemoryMax", "1G"],
              ["CPUQuota", "100%"],
              ["Nice", "10"],
            ])
          )
        )
      );
    }
  }
);
