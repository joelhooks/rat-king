import {
  AfterPublish,
  HostShell,
} from "@rat-king/alchemy-nest/host-operations";
import type { Interface } from "@rat-king/alchemy-nest/host-operations";
import { RatsNest } from "@rat-king/alchemy-nest/RatsNest";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";

import { stageName } from "./config.ts";
import { StoreSyncReceipt } from "./ship-config.ts";
import { shipAttempt } from "./ship-restart.ts";

export const syncLimitSeconds = 120;

export const answerWithinSeconds = 100;

const quietStartMinuteUTC = 9 * 60 + 30;

const quietEndMinuteUTC = 13 * 60 + 45;

export const syncScript = String.raw`
import json, subprocess, sys, time
path, limit, answer = sys.argv[1:4]
start = time.monotonic()
run = subprocess.Popen(['timeout',limit,'sync','-f',path], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
try:
    code = run.wait(timeout=float(answer))
    result = dict(outcome='synced') if code == 0 else dict(outcome='failed',reason='sync ended with code %d' % code)
except subprocess.TimeoutExpired:
    result = dict(outcome='unfinished',reason='sync still running after %s s' % answer)
print(json.dumps(dict(result,durationSeconds=round(time.monotonic()-start,3))))
`;

const SyncAnswer = Schema.fromJsonString(
  Schema.Struct({
    durationSeconds: Schema.Finite,
    outcome: Schema.Literals(["synced", "failed", "unfinished"]),
    reason: Schema.optionalKey(Schema.NonEmptyString),
  })
);

const inBackupHours = (epochMillis: number) => {
  const minute = Math.floor(epochMillis / 60_000) % 1440;

  return minute >= quietStartMinuteUTC && minute < quietEndMinuteUTC;
};

export const syncStore = Effect.fn("Ship.syncStore")(function* syncStore(
  shell: Pick<Interface, "exec">,
  path: string
) {
  const start = yield* Clock.currentTimeMillis;
  const at = start / 1000;

  if (inBackupHours(start)) {
    return {
      at,
      outcome: "skipped",
      reason: "backup hours, 09:30 to 13:45 UTC",
    } satisfies typeof StoreSyncReceipt.Type;
  }

  const answer = yield* shell
    .exec([
      "python3",
      "-c",
      syncScript,
      path,
      String(syncLimitSeconds),
      String(answerWithinSeconds),
    ])
    .pipe(
      Effect.flatMap(({ stdout }) => Schema.decodeEffect(SyncAnswer)(stdout)),
      Effect.timeout("2 minutes"),
      Effect.option
    );

  if (Option.isSome(answer)) {
    return { ...answer.value, at } satisfies typeof StoreSyncReceipt.Type;
  }

  const end = yield* Clock.currentTimeMillis;

  return {
    at,
    durationSeconds: (end - start) / 1000,
    outcome: "failed",
    reason: "no answer from the mail host",
  } satisfies typeof StoreSyncReceipt.Type;
});

export const storeSyncPath = (events: string) => `${events}.sync`;

export const recordStoreSync = Effect.fn("Ship.recordStoreSync")(
  function* recordStoreSync(
    events: string,
    receipt: typeof StoreSyncReceipt.Type
  ) {
    yield* (yield* FileSystem.FileSystem).writeFileString(
      storeSyncPath(events),
      yield* Schema.encodeEffect(Schema.fromJsonString(StoreSyncReceipt))(
        receipt
      ),
      { mode: 0o600 }
    );
  }
);

export const readStoreSync = Effect.fn("Ship.readStoreSync")(
  function* readStoreSync(events: string) {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(storeSyncPath(events)))) {
      return Option.none<typeof StoreSyncReceipt.Type>();
    }

    return Option.some(
      yield* Schema.decodeEffect(Schema.fromJsonString(StoreSyncReceipt))(
        yield* fs.readFileString(storeSyncPath(events))
      )
    );
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("STORE_SYNC_RECORD_UNREADABLE", failure)
      ),
      Effect.orElseSucceed(() => Option.none<typeof StoreSyncReceipt.Type>())
    )
);

const syncAfterPublish = Effect.fn("Ship.syncAfterPublish")(
  function* syncAfterPublish(
    shell: Pick<Interface, "exec">,
    path: string,
    events: string
  ) {
    const receipt = yield* syncStore(shell, path);

    yield* receipt.outcome === "failed" || receipt.outcome === "unfinished"
      ? Effect.logWarning("STORE_SYNC", receipt)
      : Effect.log("STORE_SYNC", receipt);

    yield* recordStoreSync(events, receipt).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("STORE_SYNC_RECORD_FAILED", failure)
      ),
      Effect.ignore
    );
  }
);

export const storeSyncLayer = Layer.effect(
  AfterPublish,
  Effect.gen(function* storeSyncAfterPublish() {
    const attempt = yield* shipAttempt;

    if (Option.isNone(attempt) || (yield* stageName) !== "fleet") {
      return { run: Effect.void };
    }

    const node = yield* (yield* RatsNest.Host).node(
      yield* Config.String("RAT_KING_LIVE_NODE")
    );

    const fs = yield* FileSystem.FileSystem;

    const run = syncAfterPublish(
      yield* HostShell,
      `${node.dataRoot}/seaweedfs`,
      attempt.value.events
    ).pipe(Effect.provideService(FileSystem.FileSystem, fs));

    return { run };
  })
);
