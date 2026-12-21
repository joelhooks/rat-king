import { homedir } from "node:os";
import { fileURLToPath, URL } from "node:url";

import { Console, Effect, Result, Runtime, Schema } from "effect";
import { createMachine, transition } from "xstate";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { localExec } from "../../packages/alchemy-nest/src/local-exec.ts";
import { backupLockPath } from "./backup-units.ts";
import { MailboxKeyProof } from "./restore-drill-mailbox-projection.ts";
import {
  RestoreDrillFailure,
  WeeklyLauncherFailure,
} from "./restore-drill-receipts.ts";
import { loadStageConfig } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export const namedDrill = (action: string, flags: readonly string[]) =>
  action === "restore-drill" &&
  flags.length === 2 &&
  flags[0] === "--archive" &&
  /^\d{8}T\d{6}\.\d{6}Z-[a-f0-9]{32}$/u.test(flags[1] ?? "");

const Text = Schema.NonEmptyString;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Tree = Schema.Struct({ bytes: Count, directories: Count, files: Count });

export const restoreDrillLifecycle = createMachine({
  context: {},
  id: "mailbox-restore-drill",
  initial: "configured",
  states: {
    checkingReceipt: {
      on: { rejected: { target: "failed" }, verified: { target: "complete" } },
    },
    complete: { type: "final" },
    configured: { on: { started: { target: "running" } } },
    failed: { type: "final" },
    running: {
      on: {
        failed: { target: "failed" },
        finished: { target: "checkingReceipt" },
      },
    },
  },
});

export const PassingDrillReceipt = Schema.Struct({
  archiveId: Text.check(
    Schema.isPattern(/^\d{8}T\d{6}\.\d{6}Z-[a-f0-9]{32}$/u)
  ),
  error: Schema.Null,
  proofs: Schema.Struct({
    health: Schema.Struct({ commit: Text, version: Text }),
    inventories: Schema.Struct({ celld: Tree, seaweedfs: Tree }),
    lease: Schema.Struct({
      did: Text,
      expiresAt: Schema.Finite,
      generation: Count,
      leaseId: Text,
    }),
    mailboxCounts: Schema.Struct({
      events: Count,
      mailboxes: Count.check(Schema.isGreaterThan(0)),
      messages: Count.check(Schema.isGreaterThan(0)),
      tolerance: Schema.Literal(0),
    }),
    mailboxKeyProofs: Schema.Array(MailboxKeyProof).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(2)
    ),
    message: Schema.Struct({
      messageId: Text,
      recipientDid: Text,
      senderDid: Text,
      seq: Count.check(Schema.isGreaterThan(0)),
    }),
    sha256: Text.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  }),
  runId: Text.check(Schema.isPattern(/^[a-f0-9]{32}$/u)),
  schemaVersion: Schema.Literal(1),
  status: Schema.Literal("pass"),
  teardown: Schema.Struct({
    processesAbsent: Schema.Literal(true),
    rootAbsent: Schema.Literal(true),
    unitAbsent: Schema.Literal(true),
  }),
});

const JournalSummary = Schema.fromJsonString(
  Schema.Struct({
    failureReason: Schema.optionalKey(RestoreDrillFailure),
    runId: PassingDrillReceipt.fields.runId,
    status: Schema.Literals(["pass", "fail"]),
    teardown: Schema.Struct({
      processesAbsent: Schema.optionalKey(Schema.Boolean),
      rootAbsent: Schema.optionalKey(Schema.Boolean),
      unitAbsent: Schema.optionalKey(Schema.Boolean),
    }),
  })
);

const logDrillSummary = (output: string) => {
  const receipt = Schema.decodeResult(JournalSummary)(output);

  return Result.isFailure(receipt)
    ? Console.error(
        "Weekly restore drill returned no readable receipt; inspecting systemd result"
      )
    : Console.log(
        "Weekly restore drill receipt:",
        JSON.stringify(receipt.success)
      );
};

export const restoreDrill = Effect.fn("MailboxRestore.drill")(
  function* restoreDrill(
    config: StageConfigValue,
    mode: "manual" | "weekly" = "manual",
    archiveId?: string
  ) {
    if (
      config.runtime.RAT_KING_STAGE !== "fleet" ||
      config.restoreDrill === undefined
    ) {
      return yield* refuse(
        "Restore drill requires fleet stage and explicit restoreDrill configuration"
      );
    }

    const { weekly, ...settings } = config.restoreDrill;

    if (mode === "weekly" && weekly === undefined) {
      return yield* refuse("Weekly restore drill is not configured");
    }

    let state = restoreDrillLifecycle.resolveState({
      context: {},
      value: "configured",
    });

    const checkpoint = (type: string) => {
      [state] = transition(restoreDrillLifecycle, state, { type });
    };

    checkpoint("started");

    const shell = yield* localExec;

    const workerSettings = {
      ...settings,
      archiveId: mode === "manual" ? archiveId : undefined,
      backupRoot: config.runtime.RAT_KING_BACKUP_ROOT,
      inventory: config.runtime.RATS_NEST_INSTANCE,
    };

    if (mode === "weekly") {
      workerSettings.isolationScope = "user";
    }

    const result = yield* shell.exec([
      "python3",
      fileURLToPath(new URL("restore-drill.py", import.meta.url)),
      JSON.stringify(workerSettings),
      settings.receipts,
      "--snapshot-format",
      fileURLToPath(new URL("backup-format.py", import.meta.url)),
      ...(mode === "weekly"
        ? ["--backup-lock", backupLockPath(homedir())]
        : []),
    ]);

    const output = yield* Schema.decodeUnknownEffect(Schema.String)(
      result.stdout
    );

    yield* mode === "weekly"
      ? logDrillSummary(output.trim())
      : Console.log(output.trim());

    if (result.code !== 0) {
      checkpoint("failed");

      return yield* refuse("Restore drill failed; inspect its JSONL receipt");
    }

    checkpoint("finished");
    yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PassingDrillReceipt)
    )(output.trim()).pipe(
      Effect.mapError(() => {
        checkpoint("rejected");

        return refuse(
          "Restore drill returned an incomplete proof or teardown receipt"
        );
      })
    );
    checkpoint("verified");

    if (!state.matches("complete")) {
      return yield* refuse("Restore drill lifecycle did not complete");
    }

    return yield* Effect.void;
  }
);

const launchError = (code: keyof typeof WeeklyLauncherFailure) =>
  Object.assign(new Error(`Weekly restore drill: ${code}`), {
    [Runtime.errorExitCode]: WeeklyLauncherFailure[code],
  });

export const scheduledRestoreDrill = Effect.fn("MailboxRestore.scheduled")(
  function* scheduledRestoreDrill(expectedReceipt: string | undefined) {
    const config = yield* loadStageConfig.pipe(
      Effect.mapError(() => launchError("config-invalid"))
    );

    if (config.runtime.RAT_KING_STAGE !== "fleet") {
      return yield* Effect.fail(launchError("wrong-stage"));
    }

    if (config.restoreDrill?.weekly === undefined) {
      return yield* Effect.fail(launchError("not-configured"));
    }

    if (config.restoreDrill.receipts !== expectedReceipt) {
      return yield* Effect.fail(launchError("receipt-mismatch"));
    }

    return yield* restoreDrill(config, "weekly");
  }
);
