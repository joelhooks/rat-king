import { Duration, Effect, Option, Schema } from "effect";

import type { Interface } from "./host-shell.ts";
import { s3Script } from "./s3-script.ts";

export const STORAGE_READY_BOUND = Duration.seconds(120);

export const STORAGE_READY_POLL = Duration.millis(250);

const Response = Schema.Struct({ status: Schema.Int });

export type StorageReadiness = "Ready" | "TimedOut";

export const waitForStorage = Effect.fn("Startup.waitForStorage")(
  function* waitForStorage(
    shell: Pick<Interface, "exec">,
    input: {
      readonly home: string;
      readonly endpoint: string;
      readonly bucket: string;
      readonly configuration?: string;
    }
  ) {
    const writable = shell
      .exec([
        "python3",
        "-c",
        s3Script,
        `${input.configuration ?? `${input.home}/.config/rat-king`}/s3.json`,
        input.endpoint,
        input.bucket,
        "writable",
      ])
      .pipe(
        Effect.map(
          (result) =>
            result.code === 0 &&
            Option.exists(
              Schema.decodeUnknownOption(Schema.fromJsonString(Response))(
                result.stdout
              ),
              ({ status }) => status === 200
            )
        ),
        Effect.orElseSucceed(() => false)
      );

    const poll: Effect.Effect<StorageReadiness> = Effect.gen(
      function* untilReady() {
        while (!(yield* writable)) {
          yield* Effect.sleep(STORAGE_READY_POLL);
        }

        return "Ready" as const;
      }
    );

    return yield* poll.pipe(
      Effect.timeoutOrElse({
        duration: STORAGE_READY_BOUND,
        orElse: () =>
          Effect.logError(
            `STORAGE_NOT_READY_STARTING_ANYWAY: ${input.bucket} at ${input.endpoint} did not accept an authenticated conditional write within ${Duration.format(STORAGE_READY_BOUND)}; celld starts without it`
          ).pipe(Effect.as("TimedOut" as const)),
      })
    );
  }
);
