import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class CommandFailed extends Schema.TaggedError<CommandFailed>()(
  "CommandFailed",
  {
    command: Schema.String,
    neverStarted: Schema.optionalKey(Schema.Boolean),
    reason: Schema.String,
  }
) {}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderrTail?: string;
}

export const COMMAND_OUTPUT_BYTES = 16_777_216;

export const runCommand = Effect.fn("RatKing.runCommand")(function* runCommand(
  argv: readonly [string, ...string[]],
  input?: Uint8Array,
  options?: {
    readonly timeoutMs?: number;
    readonly captureStderrTail?: boolean;
    readonly forceKillAfterMs?: number;
  }
) {
  const [command, ...args] = argv;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const failed = (reason: string) => () =>
    new CommandFailed({ command, reason });

  return yield* Effect.gen(function* run() {
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command, args, {
          forceKillAfter: options?.forceKillAfterMs,
          stderr: options?.captureStderrTail === true ? "pipe" : "ignore",
          stdin: input === undefined ? "ignore" : Stream.succeed(input),
        })
      )
      .pipe(
        Effect.mapError(
          () =>
            new CommandFailed({
              command,
              neverStarted: true,
              reason: "Command could not start",
            })
        )
      );

    const chunks: Uint8Array[] = [];
    let bytes = 0;

    const tail =
      options?.captureStderrTail === true ? new Uint8Array(4096) : undefined;

    let used = 0;

    const [code] = yield* Effect.all(
      [
        handle.exitCode,
        tail === undefined
          ? Effect.void
          : Stream.runForEach(handle.stderr, (chunk) =>
              Effect.sync(() => {
                const end = chunk.subarray(-tail.length);
                const keep = Math.min(used, tail.length - end.length);
                tail.copyWithin(0, used - keep, used);
                tail.set(end, keep);
                used = keep + end.length;
              })
            ),
        Stream.runForEach(handle.stdout, (chunk) =>
          Effect.suspend(() => {
            if (bytes + chunk.length > COMMAND_OUTPUT_BYTES) {
              return Effect.fail(failed("Command output too large")());
            }

            bytes += chunk.length;

            if (chunk.length > 0) {
              chunks.push(chunk);
            }

            return Effect.void;
          })
        ),
      ],
      { concurrency: "unbounded" }
    );

    const output = new Uint8Array(bytes);
    let offset = 0;

    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }

    const result: CommandResult = {
      code,
      stdout: new TextDecoder().decode(output),
    };

    return tail === undefined
      ? result
      : {
          ...result,
          stderrTail: new TextDecoder().decode(tail.subarray(0, used)),
        };
  }).pipe(
    Effect.scoped,
    Effect.mapError((error) =>
      Schema.is(CommandFailed)(error)
        ? error
        : failed("Command could not run")()
    ),
    Effect.timeoutOrElse({
      duration: options?.timeoutMs ?? 30_000,
      orElse: () => Effect.fail(failed("Command timed out")()),
    })
  );
});
