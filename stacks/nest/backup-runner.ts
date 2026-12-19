import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";

import { backupExec } from "./backup-exec.ts";
import { stagingRootFlag } from "./backup-units.ts";
import { BackupInput, runBackup } from "./backup.ts";

const singleOrRefusedList = (values: readonly string[]) =>
  values.length > 1 ? values : values[0];

export const parseBackupArguments = (argv: readonly string[]) => {
  const staged = argv.flatMap((argument) =>
    argument.startsWith(stagingRootFlag)
      ? [argument.slice(stagingRootFlag.length)]
      : []
  );

  const rest = argv.filter((argument) => !argument.startsWith(stagingRootFlag));
  const cells = rest[0] === "--cells";

  const [dataRoot, backupRoot, version, commit, home, healthUrl] = rest.slice(
    cells ? 1 : 0
  );

  return Schema.decodeUnknownEffect(BackupInput)({
    backupRoot,
    commit,
    dataRoot,
    healthUrl,
    home,
    stagingRoot: singleOrRefusedList(staged),
    target: cells ? "cells" : "mailbox",
    version,
  });
};

export const program = Effect.gen(function* backupMain() {
  const input = yield* parseBackupArguments(process.argv.slice(2));

  yield* runBackup(yield* backupExec, input);
});

if (import.meta.main) {
  NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
}
