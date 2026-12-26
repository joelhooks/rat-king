import { lateLine } from "@rat-king/ratking-client/late-line";
import { NotDelivered } from "@rat-king/ratking-client/ratking";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import { Clock, Console, Context, Effect, Option } from "effect";

import { entryDocument } from "./entries.ts";
import type { ResultFields } from "./output.ts";
import { inboxLine } from "./render.ts";

export const writeHeld = (stream: NodeJS.WritableStream, text: string) =>
  Effect.callback<null, NotDelivered>((resume) => {
    const failed = () => {
      resume(
        Effect.fail(
          new NotDelivered({
            code: "Uncertain",
            reason:
              "Could not write held mail. Check the inbox before trying again.",
          })
        )
      );
    };

    const written = (error?: Error | null) => {
      if (error) {
        failed();

        return;
      }

      stream.off("error", failed);
      resume(Effect.succeed(null));
    };

    stream.once("error", failed);

    try {
      stream.write(text, written);
    } catch {
      stream.off("error", failed);
      failed();
    }
  }).pipe(Effect.asVoid);

export const HoldWriter = Context.Reference<
  (text: string) => Effect.Effect<void, NotDelivered>
>("ratking-cli/HoldWriter", {
  defaultValue: () => (text) => writeHeld(process.stdout, text),
});

const write = (text: string) => HoldWriter.use((send) => send(text));

export const heldOutput = (json: boolean) => {
  let acknowledged = 0;
  let shown = 0;
  let started = false;
  const skipped = { delegated: 0, expired: 0, settled: 0, unopenable: 0 };
  let remaining = 0;

  const manual = {
    acknowledged: () => {
      acknowledged += 1;
    },
    remaining: (count: number) => {
      remaining = count;
    },
    skipped: (reason: keyof typeof skipped) => {
      skipped[reason] += 1;
    },
  };

  const show = Effect.fn("HeldOutput.show")(function* show(entry: Peeked) {
    const late = lateLine([entry.received.id], yield* Clock.currentTimeMillis);

    if (json) {
      const item = {
        ...entryDocument(entry),
        late: Option.getOrUndefined(late),
      };

      started = true;
      yield* write(`${shown === 0 ? '{"held":[' : ","}${JSON.stringify(item)}`);
    } else {
      yield* write(
        `${[inboxLine(entry), ...Option.toArray(late)].join("\n")}\n`
      );
    }

    shown += 1;
  });

  const finish = (fields: ResultFields, ok: boolean) => {
    const end = JSON.stringify({ ...fields, acknowledged, ok });

    const line = started
      ? `],${end.slice(1)}`
      : JSON.stringify({ held: [], ...fields, acknowledged, ok });

    return write(`${line}\n`).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* brokenPipe() {
          process.exitCode = 1;
          yield* Console.error(
            "Could not finish writing held mail. Check the inbox before trying again."
          );
        })
      )
    );
  };

  const report = (name: string) => ({
    document: { name, remaining, skipped },
    lines: [
      `🐀 held ${name} · ${shown} shown · ${acknowledged} acknowledged`,
      ...Object.entries(skipped)
        .filter(([, count]) => count > 0)
        .map(([reason, count]) => `Skipped ${count} ${reason}`),
      ...(remaining > 0
        ? [`${remaining} more waiting. Repeat inbox --hold to continue.`]
        : []),
    ],
  });

  return { finish, manual, report, show };
};
