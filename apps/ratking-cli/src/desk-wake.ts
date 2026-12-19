import {
  readDeskWakeProbe,
  writeSleepDrop,
} from "@rat-king/ratking-client/desk-wake";
import { AgentName } from "@rat-king/ratking-client/name";
import { Config, Console, Effect, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

const inbox = Flag.String("inbox").pipe(
  Flag.withFallbackConfig(Config.String("RATKING_DESK_WAKE_INBOX")),
  Flag.withDescription(
    "The alarm's request inbox; falls back to RATKING_DESK_WAKE_INBOX"
  )
);

const status = Flag.String("status").pipe(
  Flag.withFallbackConfig(Config.String("RATKING_DESK_WAKE_STATUS")),
  Flag.withDescription(
    "The alarm's published desk-wake.json; falls back to RATKING_DESK_WAKE_STATUS"
  )
);

const name = Argument.String("name").pipe(
  Argument.withDescription("The desk's Rat King name, e.g. project/desk")
);

const report = <R>(
  command: string,
  run: Effect.Effect<object, { readonly reason: string }, R>
) =>
  run.pipe(
    Effect.matchEffect({
      onFailure: (failure) =>
        Console.log(
          JSON.stringify({ command, error: failure.reason, ok: false })
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            })
          )
        ),
      onSuccess: (document) =>
        Console.log(JSON.stringify({ command, ok: true, ...document })),
    })
  );

const validName = (value: string) =>
  Schema.decodeUnknownEffect(AgentName)(value).pipe(
    Effect.mapError(() => ({ reason: "Not a valid Rat King name" }))
  );

const sleepCommand = Command.make(
  "sleep",
  {
    canary: Flag.Boolean("canary").pipe(Flag.withDefault(false)),
    inbox,
    name,
  },
  (args) =>
    report(
      "desk-wake sleep",
      validName(args.name).pipe(
        Effect.flatMap((desk) =>
          writeSleepDrop(args.inbox, {
            action: "sleep",
            name: desk,
            ...(args.canary ? { canary: true as const } : undefined),
          })
        ),
        Effect.map((drop) => ({ id: drop.id, name: drop.name }))
      )
    )
).pipe(
  Command.withDescription(
    "Register a desk the alarm must wake on mail. Run every time Muster lets a desk sleep, including after a restore; it also renews the registration. Then wait for probe to show listed, healthReadable and chainOk."
  )
);

const releaseCommand = Command.make("release", { inbox, name }, (args) =>
  report(
    "desk-wake release",
    validName(args.name).pipe(
      Effect.flatMap((desk) =>
        writeSleepDrop(args.inbox, { action: "release", name: desk })
      ),
      Effect.map((drop) => ({ id: drop.id, name: drop.name }))
    )
  )
).pipe(
  Command.withDescription(
    "Stop watching a desk: it was closed, or Muster decided not to sleep it."
  )
);

const probeCommand = Command.make("probe", { name, status }, (args) =>
  report(
    "desk-wake probe",
    validName(args.name).pipe(
      Effect.flatMap((desk) =>
        readDeskWakeProbe(args.status, desk).pipe(
          Effect.map((probe) => ({ name: desk, ...probe }))
        )
      )
    )
  )
).pipe(
  Command.withDescription(
    "Read whether the alarm watches a desk, can read its health and has a working wake chain. Sleep only when listed, healthReadable and chainOk are all true."
  )
);

export const deskWakeCommand = Command.make("desk-wake").pipe(
  Command.withDescription(
    "Sleep registration for the alarm's wake-on-mail: sleep, release, probe. Always prints one JSON line."
  ),
  Command.withSubcommands([sleepCommand, releaseCommand, probeCommand])
);
