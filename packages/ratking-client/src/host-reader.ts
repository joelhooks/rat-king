import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";

import { Settings } from "./config.ts";
import { provisionLabel } from "./name.ts";
import { ProcessProbe } from "./process-probe.ts";
import { HeartbeatJson, READER_STUCK_MS } from "./reader-health.ts";

export const hostReaderRunning = Effect.fn("RatKing.hostReaderRunning")(
  function* hostReaderRunning(name: string) {
    const settings = yield* Settings;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const probe = yield* ProcessProbe;
    const now = yield* Clock.currentTimeMillis;

    const beat = yield* fs
      .readFileString(
        path.join(settings.state, "readers", `${provisionLabel(name)}.json`)
      )
      .pipe(Effect.flatMap(Schema.decodeEffect(HeartbeatJson)), Effect.option);

    return Option.exists(
      beat,
      (value) =>
        value.name === name &&
        (value.state === "Live" || value.state === "Retrying") &&
        now - DateTime.toEpochMillis(value.updatedAt) <= READER_STUCK_MS &&
        probe.alive(value.pid)
    );
  }
);
