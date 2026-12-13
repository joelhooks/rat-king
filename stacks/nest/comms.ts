import {
  DateTime,
  Effect,
  FileSystem,
  Match,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { shellQuote } from "../../packages/alchemy-nest/src/ssh.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

const Receipt = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  fallback: Schema.optionalKey(Schema.Struct({ status: Schema.String })),
  path: Schema.optionalKey(Schema.String),
});

const Frame = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("receipt"), line: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("quarantine") }),
]);

export const Counts = Schema.Struct({
  fallbacks: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lost: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  quarantined: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sent: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type CountsValue = typeof Counts.Type;

export const doneBar = (local: CountsValue, remote: CountsValue | null) =>
  local.lost === 0 && (remote === null || remote.lost === 0);

export const commsSources = ({ local, remote }: StageConfigValue["comms"]) =>
  remote === undefined ? [local] : [local, remote];

export const countFrames = <E, R>(
  frames: Stream.Stream<typeof Frame.Type, E, R>,
  cut: number
) =>
  Effect.gen(function* accumulateFrames() {
    let sent = 0;
    let fallbacks = 0;
    let lost = 0;
    let quarantined = 0;
    yield* Stream.runForEach(frames, (frame) =>
      Match.value(frame).pipe(
        Match.when({ kind: "quarantine" }, () =>
          Effect.sync(() => {
            quarantined += 1;
          })
        ),
        Match.when({ kind: "receipt" }, (receipt) =>
          Effect.gen(function* receiptFrame() {
            const row = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Receipt)
            )(receipt.line);

            if (DateTime.toEpochMillis(row.at) <= cut) {
              return;
            }

            sent += 1;

            if (row.path === "intercom-fallback") {
              fallbacks += 1;

              if (row.fallback?.status === "failed") {
                lost += 1;
              }
            }
          })
        ),
        Match.exhaustive
      )
    );

    return { fallbacks, lost, quarantined, sent } satisfies CountsValue;
  });

const unavailable = (detail: string) =>
  `Comms counts unavailable: ${detail}; no zero-count fallback` as const;

export const commsFailureReasons = {
  exit: unavailable("collector exited non-zero"),
  failed: unavailable("collector failed"),
  parse: unavailable("collector output unreadable"),
  quarantineMissing: unavailable("quarantine directory missing"),
  receiptsCorrupt: unavailable("receipts file unreadable"),
  receiptsMissing: unavailable("receipts file missing"),
  receiptsPermission: unavailable("receipts unreadable (permission)"),
  ssh: unavailable("ssh to the remote failed"),
  start: unavailable("collector could not run"),
  timeout: unavailable("collector timed out"),
} as const;

const commsFailure = (kind: keyof typeof commsFailureReasons) =>
  new FleetError({ reason: commsFailureReasons[kind] });

const commsReasons = new Set<string>(Object.values(commsFailureReasons));

const isFleetError = Schema.is(FleetError);

const exitFailure = (code: number, remote: boolean) =>
  Match.value(code).pipe(
    Match.when(3, () => commsFailure("receiptsMissing")),
    Match.when(4, () => commsFailure("quarantineMissing")),
    Match.when(5, () => commsFailure("receiptsPermission")),
    Match.when(6, () => commsFailure("receiptsCorrupt")),
    Match.when(255, () => commsFailure(remote ? "ssh" : "exit")),
    Match.orElse(() => commsFailure("exit"))
  );

const fixedFailure = (failure: { readonly _tag: string }) => {
  if (isFleetError(failure) && commsReasons.has(failure.reason)) {
    return failure;
  }

  return Predicate.isTagged(failure, "PlatformError")
    ? commsFailure("start")
    : commsFailure("failed");
};

export const collectComms = Effect.fn("Nest.collectComms")(
  function* collectComms(
    paths:
      | StageConfigValue["comms"]["local"]
      | NonNullable<StageConfigValue["comms"]["remote"]>,
    cut: number,
    mode?: "quarantine" | "receipts"
  ) {
    const fs = yield* FileSystem.FileSystem;

    const script = yield* fs.readFileString(
      new URL("comms-collector.py", import.meta.url).pathname
    );

    const input = {
      ...paths,
      cut: cut / 1000,
      onlyQuarantine: mode === "quarantine",
    };

    const config =
      mode === "receipts" ? { ...input, skipQuarantine: true } : input;

    const source = `import json\nconfig = ${JSON.stringify(JSON.stringify(config))}\nimport io, sys\nsys.stdin = io.StringIO(config)\n${script}`;
    const remote = "ssh" in paths;
    const command = remote ? "ssh" : "python3";

    const args = remote
      ? [
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "ConnectTimeout=5",
          "--",
          paths.ssh,
          `python3 -I -c ${shellQuote(source)}`,
        ]
      : ["-I", "-c", source];

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: "ignore" })
    );

    const frames = handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.length > 0),
      Stream.mapEffect((line) =>
        Schema.decodeEffect(Schema.fromJsonString(Frame))(line).pipe(
          Effect.mapError(() => commsFailure("parse"))
        )
      )
    );

    const [counts, code] = yield* Effect.all(
      [
        countFrames(frames, cut).pipe(
          Effect.mapError((failure) =>
            Predicate.isTagged(failure, "SchemaError")
              ? commsFailure("receiptsCorrupt")
              : failure
          )
        ),
        handle.exitCode,
        Stream.runDrain(handle.stderr),
      ],
      { concurrency: "unbounded" }
    );

    if (code !== 0) {
      return yield* exitFailure(code, remote);
    }

    return counts;
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.mapError(fixedFailure),
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () => Effect.fail(commsFailure("timeout")),
      })
    )
);
