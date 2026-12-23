import { nameStanding } from "@rat-king/ratking-client/standing";
import { Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";

import type { Report } from "./output.ts";
import { commonFlags, conclude } from "./session.ts";
import { StandingUnavailable } from "./standing-unavailable.ts";

export const standingCommand = Command.make(
  "standing",
  { json: commonFlags.json, name: Argument.String("name") },
  (args) =>
    conclude(
      "standing",
      { as: Option.none(), json: args.json },
      nameStanding(args.name).pipe(
        Effect.map((standing): Report => ({
          document: standing,
          lines: [
            `🐀 standing ${standing.name} · ${standing.status} · ${standing.observedAt === null ? "not observed" : `observed ${standing.observedAt}`}`,
            `${standing.did} (${standing.resolved})`,
          ],
        })),
        Effect.mapError(({ reason }) => new StandingUnavailable({ reason }))
      )
    )
).pipe(
  Command.withDescription(
    "Read whether a name is live, idle, retired, unknown or notFound. Signs with this host's issuer key: needs no name, no operator rights and no lease, and opens no Mailbox. A failure exits non-zero and is not an unknown."
  )
);
