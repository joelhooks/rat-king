import { Effect } from "effect";
import type { FileSystem, Path } from "effect";

import type { ProcessProbeValue } from "./process-probe.ts";

export const replacePrivateFile = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  file: string,
  text: string
) =>
  Effect.acquireUseRelease(
    fs.makeTempDirectory({
      directory: path.dirname(file),
      prefix: `.publish-${process.pid}-`,
    }),
    (staging) => {
      const temp = path.join(staging, "value");

      return fs
        .writeFileString(temp, text, { flag: "wx", mode: 0o600 })
        .pipe(Effect.andThen(fs.rename(temp, file)));
    },
    (staging) =>
      fs.remove(staging, { force: true, recursive: true }).pipe(Effect.ignore)
  );

const stagingName = /^\.publish-(?<pid>[1-9]\d{0,8})-[A-Za-z0-9]{6}$/u;

export const reapPrivateFiles = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  probe: ProcessProbeValue
) =>
  Effect.gen(function* reap() {
    for (const name of yield* fs.readDirectory(directory)) {
      const pid = stagingName.exec(name)?.groups?.pid;

      if (pid !== undefined && !probe.alive(Number(pid))) {
        yield* fs
          .remove(path.join(directory, name), { force: true, recursive: true })
          .pipe(Effect.ignore);
      }
    }
  }).pipe(Effect.ignore);
