import {
  Clock,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Random,
  Schema,
} from "effect";

import { AgentName } from "../../mailbox-client/src/payload.ts";

export const SLEEP_DROP_SUFFIX = ".sleep";

export const SLEEP_DROP_MAX_BYTES = 1024;

export const STATUS_STALE_MS = 3 * 60_000;

export const READ_FRESH_MS = 5 * 60_000;

export const SleepDropId = Schema.String.check(
  Schema.isPattern(/^\d{20}-[0-9a-f]{32}$/u)
);

export const SleepDrop = Schema.Struct({
  action: Schema.Literals(["sleep", "release"]),
  canary: Schema.optionalKey(Schema.Literal(true)),
  id: SleepDropId,
  name: AgentName,
});

export type SleepDropValue = typeof SleepDrop.Type;

export const sleepDropIssuedAt = (id: string) =>
  Number(BigInt(id.slice(0, 20)) / 1_000_000n);

export const DeskWakeStatusDesk = Schema.Struct({
  asleep: Schema.Boolean,
  canary: Schema.optionalKey(Schema.Literal(true)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  healthReadable: Schema.Boolean,
  lastSent: Schema.NullOr(Schema.Finite),
  lastWanted: Schema.NullOr(Schema.Finite),
  listed: Schema.Boolean,
  wakeFailing: Schema.optionalKey(Schema.Boolean),
});

export const DeskWakeStatus = Schema.Struct({
  canaryFiring: Schema.optionalKey(Schema.Boolean),
  desks: Schema.Record(Schema.String, DeskWakeStatusDesk),
  generatedAt: Schema.Finite,
  version: Schema.Literal(1),
});

export type DeskWakeStatusValue = typeof DeskWakeStatus.Type;

export const DeskWakeProbe = Schema.Struct({
  chainOk: Schema.Boolean,
  expiresAt: Schema.NullOr(Schema.String),
  healthReadable: Schema.Boolean,
  lastSent: Schema.NullOr(Schema.String),
  lastWanted: Schema.NullOr(Schema.String),
  listed: Schema.Boolean,
});

export type DeskWakeProbeValue = typeof DeskWakeProbe.Type;

const iso = (at: number | null | undefined) =>
  at === null || at === undefined
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(at));

export const probeDesk = (
  status: DeskWakeStatusValue,
  name: string,
  now: number
): DeskWakeProbeValue => {
  const fresh =
    status.generatedAt <= now + 60_000 &&
    now - status.generatedAt <= STATUS_STALE_MS;

  const desk = Object.hasOwn(status.desks, name)
    ? status.desks[name]
    : undefined;

  return {
    chainOk:
      fresh && status.canaryFiring === false && desk?.wakeFailing === false,
    expiresAt: iso(desk?.expiresAt),
    healthReadable: fresh && desk?.healthReadable === true,
    lastSent: iso(desk?.lastSent),
    lastWanted: iso(desk?.lastWanted),
    listed: fresh && desk?.listed === true,
  };
};

export class DeskWakeFileError extends Data.TaggedError("DeskWakeFileError")<{
  readonly reason: string;
}> {}

const hex = Random.nextIntBetween(0, 0xff_ff_ff_ff).pipe(
  Effect.map((value) => value.toString(16).padStart(8, "0"))
);

export const newSleepDropId = Effect.gen(function* newSleepDropId() {
  const nanos = yield* Clock.currentTimeNanos;
  const parts = yield* Effect.all([hex, hex, hex, hex]);

  return `${nanos.toString().padStart(20, "0")}-${parts.join("")}`;
});

const failed = (reason: string) => () => new DeskWakeFileError({ reason });

export const writeSleepDrop = Effect.fn("DeskWake.writeSleepDrop")(
  function* writeSleepDrop(inbox: string, request: Omit<SleepDropValue, "id">) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const unwritable = failed(
      "Desk wake drop could not be written to the inbox"
    );

    const directory = yield* fs
      .stat(inbox)
      .pipe(Effect.mapError(failed("Desk wake inbox is unreadable")));

    if (directory.type !== "Directory") {
      return yield* new DeskWakeFileError({
        reason: "Desk wake inbox is not a directory",
      });
    }

    const drop = yield* newSleepDropId.pipe(
      Effect.flatMap((id) =>
        Schema.decodeUnknownEffect(SleepDrop)({ ...request, id })
      ),
      Effect.mapError(failed("Desk wake drop is invalid"))
    );

    const text = `${yield* Schema.encodeEffect(Schema.fromJsonString(SleepDrop))(drop).pipe(Effect.mapError(unwritable))}\n`;

    const temp = path.join(inbox, `.${drop.id}.tmp`);

    yield* fs
      .writeFileString(temp, text, { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError(unwritable));

    yield* Effect.gen(function* publish() {
      const written = yield* fs.stat(temp).pipe(Effect.mapError(unwritable));

      if (
        Option.getOrUndefined(written.gid) !==
        Option.getOrUndefined(directory.gid)
      ) {
        return yield* new DeskWakeFileError({
          reason: "Desk wake drop did not inherit the inbox group",
        });
      }

      yield* fs.chmod(temp, 0o640).pipe(Effect.mapError(unwritable));

      return yield* fs
        .rename(temp, path.join(inbox, `${drop.id}${SLEEP_DROP_SUFFIX}`))
        .pipe(Effect.mapError(unwritable));
    }).pipe(Effect.tapError(() => fs.remove(temp).pipe(Effect.ignore)));

    return drop;
  }
);

export const readDeskWakeProbe = Effect.fn("DeskWake.readProbe")(
  function* readDeskWakeProbe(file: string, name: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);

    const status = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(DeskWakeStatus)
    )(text);

    return probeDesk(status, name, yield* Clock.currentTimeMillis);
  },
  Effect.mapError(failed("Desk wake status is missing or unreadable"))
);
