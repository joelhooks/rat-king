import { Config, Effect, Option } from "effect";

import { Settings } from "./config.ts";
import type { Issuer } from "./issuer.ts";
import { isReserved } from "./name.ts";
import type { SecretStore } from "./secrets.ts";
import {
  deriveRecord,
  enrolAndMint,
  threadRow,
  T3EnrollmentError,
} from "./t3-enrollment.ts";

export type SigningServices = Settings | Issuer | SecretStore;

export const t3Thread = Config.option(Config.String("T3CODE_THREAD_ID")).pipe(
  Effect.map(Option.map((thread) => thread.trim())),
  Effect.map(Option.filter((thread) => thread !== "")),
  Effect.orElseSucceed(() => Option.none<string>())
);

export const threadIdentity = Effect.fn("T3.threadIdentity")(
  function* threadIdentity(raw: string, cwd: string) {
    const { thread, record, enrolled } = yield* deriveRecord(raw, cwd);
    const { name, project, row } = record;

    if (
      (!enrolled &&
        (!Option.contains(yield* threadRow(thread), row) ||
          name !== `${project}/${row}`)) ||
      isReserved((yield* Settings).reserved, name)
    ) {
      return yield* new T3EnrollmentError({
        reason:
          "T3 identity conflicts with the thread id or a reserved name. Ask the desk to check enrollment and aliases.",
      });
    }

    const mint = enrolAndMint(thread, cwd).pipe(
      Effect.flatMap((result) =>
        result.record.name === name
          ? Effect.succeed(name)
          : Effect.fail(
              new T3EnrollmentError({
                reason:
                  "Thread enrollment changed. Check the project and retry.",
              })
            )
      )
    );

    const peek = enrolled
      ? Effect.succeed(name)
      : Effect.fail(
          new T3EnrollmentError({
            reason:
              "This T3 thread has not enrolled yet. Send or ask to enroll before reading.",
          })
        );

    return { mint, name, peek, thread };
  }
);
