import {
  awaitModule,
  refuse,
  must,
} from "@rat-king/alchemy-nest/host-operations";
import type { Interface } from "@rat-king/alchemy-nest/host-operations";
import { Effect, FileSystem, Schema } from "effect";

import { installRestoreFile, probeRestoreReader } from "./restore-transfer.ts";

const requestId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));

const archiveId = Schema.String.check(
  Schema.isPattern(/^\d{8}T\d{6}\.\d{6}Z-[a-f0-9]{32}$/u)
);

const Start = Schema.Tuple([
  Schema.Literal("--archive"),
  archiveId,
  Schema.Literal("--request"),
  requestId,
]);

const Status = Schema.Tuple([Schema.Literal("--request"), requestId]);

export const restoreJob = Effect.fn("Restore.job")(function* job(
  shell: Interface,
  home: string,
  flags: readonly string[],
  target?: {
    readonly close?: boolean;
    readonly reconcile?: boolean;
    readonly dataRoot: string;
    readonly backupRoot: string;
    readonly ipv4: string;
    readonly sidecar: boolean;
  }
) {
  const fs = yield* FileSystem.FileSystem;

  const control = yield* fs.readFileString(
    `${import.meta.dirname}/restore-control.py`
  );

  const command = ["python3", "-I", "-c", control];

  const report = Effect.fn("Restore.status")(function* report(id: string) {
    const rows = yield* must(shell, [...command, "status", home, id]);
    yield* Effect.log(rows.trim());
  });

  if (target === undefined) {
    if (flags.length === 0) {
      return yield* report("");
    }

    const [, id] = yield* Schema.decodeUnknownEffect(Status)(flags).pipe(
      Effect.mapError(() =>
        refuse("Expected restore-status [--request <32 lowercase hex digits>]")
      )
    );

    return yield* report(id);
  }

  let action = "restore-snapshot";

  if (target.close === true) {
    action = "restore-close";
  } else if (target.reconcile === true) {
    action = "restore-reconcile";
  }

  const [, archive, , id] = yield* Schema.decodeUnknownEffect(Start)(
    flags
  ).pipe(
    Effect.mapError(() =>
      refuse(
        `Expected ${action} --archive <archive ID> --request <32 lowercase hex digits>`
      )
    )
  );

  if (target.close === true) {
    const response = yield* must(shell, [
      ...command,
      "close",
      home,
      id,
      JSON.stringify({ ...target, archive, home }),
    ]).pipe(
      Effect.mapError(() =>
        refuse(`Closure uncertain. Inspect restore-status --request ${id}.`)
      )
    );

    if (response !== `manual-originals-closed ${id}\n`) {
      return yield* refuse(
        `Closure not confirmed (${response.trim()}). Inspect restore-status --request ${id} with the owner.`
      );
    }

    return yield* report(id);
  }

  if (target.reconcile === true) {
    const response = yield* must(shell, [
      ...command,
      "reconcile",
      home,
      id,
      JSON.stringify({ ...target, archive, home }),
    ]).pipe(
      Effect.mapError(() =>
        refuse(
          `Recovery uncertain. Check restore-status --request ${id} before any action.`
        )
      )
    );

    if (response !== `submitted ${id}\n`) {
      return yield* refuse(
        `Recovery not confirmed (${response.trim()}). Inspect restore-status --request ${id} and both unit journals; do not restart.`
      );
    }

    yield* Effect.log("Recovery submitted, not complete.");

    return yield* report(id);
  }

  const reader = yield* probeRestoreReader(shell, home);

  const { operatorBundle } = yield* awaitModule(
    import("@rat-king/alchemy-nest/operator-build"),
    "Restore runner build tools unavailable; install the pinned operator dependencies."
  );

  const runner = yield* installRestoreFile(
    shell,
    home,
    "runner.mjs",
    yield* operatorBundle(`${import.meta.dirname}/restore-runner.ts`)
  );

  const request = JSON.stringify({ ...target, archive, home, reader, runner });

  const received = yield* must(shell, [
    ...command,
    "start",
    home,
    id,
    request,
  ]).pipe(
    Effect.mapError(() =>
      refuse(
        `Restore submission uncertain. Run restore-status --request ${id}; do not retry or restart.`
      )
    )
  );

  if (received !== `submitted ${id}\n` && received !== `existing ${id}\n`) {
    const blocked = /^busy (?<id>[a-f0-9]{32})\n$/u.exec(received)?.groups?.id;

    if (blocked !== undefined) {
      return yield* refuse(
        `Restore ${blocked} is running or unresolved. Run restore-status --request ${blocked}.`
      );
    }

    return yield* refuse(
      `Restore not confirmed (${received.trim()}). Check restore-status --request ${id} for an archive conflict, incomplete admission or writer lock. For launch-failed inspect both units and obtain approval for restore-reconcile. Do not retry.`
    );
  }

  yield* Effect.log(
    `${received.trim()}; not proof of completion. Run restore-status --request ${id}.`
  );

  return yield* report(id);
});
