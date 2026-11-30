import { Settings } from "@rat-king/ratking-client/config";
import { ensureIdentity } from "@rat-king/ratking-client/identity";
import { canonicalName } from "@rat-king/ratking-client/name";
import { Inbox } from "@rat-king/ratking-client/ratking";
import { enrolThread } from "@rat-king/ratking-client/t3-enrollment";
import { Config, Console, Context, Effect, Option } from "effect";

import { Usage } from "./faults.ts";

export const HOLD_COMMAND = "ratking inbox --hold";

export const Cwd = Context.Reference<string>("ratking-cli/Cwd", {
  defaultValue: () => process.cwd(),
});

export const t3Thread = Config.option(Config.String("T3CODE_THREAD_ID")).pipe(
  Effect.map(Option.filter((thread) => thread.trim() !== "")),
  Effect.orElseSucceed(() => Option.none<string>())
);

const ratkingName = Config.option(Config.String("RATKING_NAME")).pipe(
  Effect.orElseSucceed(() => Option.none<string>())
);

export const signsAs = (thread: string, name: string) =>
  `T3 thread ${thread} signs as ${name}; desk keys stay with the desk`;

export const threadSigner = Effect.fn("RatkingCli.threadSigner")(
  function* threadSigner(thread: string, as: Option.Option<string>) {
    const settings = yield* Settings;

    const record = yield* enrolThread(thread, yield* Cwd).pipe(
      Effect.mapError(
        (error) =>
          new Usage({
            accepted:
              "a T3 thread whose project gives it a name of the form <project>/t3-<8 hex>",
            fix: `run ratking from the thread's project checkout, or ask the desk to enrol thread ${thread}`,
            reason: error.reason,
          })
      )
    );

    const asked = [
      ["--as", as],
      ["RATKING_NAME", yield* ratkingName],
    ] as const;

    for (const [source, other] of asked) {
      if (
        Option.isSome(other) &&
        canonicalName(settings.reserved, other.value) !== record.name
      ) {
        return yield* new Usage({
          accepted: `no --as and no RATKING_NAME, or exactly ${record.name}`,
          fix: `drop ${source}; ratking signs as ${record.name} in this thread`,
          reason: signsAs(thread, record.name),
        });
      }
    }

    yield* ensureIdentity(record.name).pipe(
      Effect.mapError(
        (error) =>
          new Usage({
            accepted: `a key for ${record.name} minted on this machine`,
            fix: "ratking doctor",
            reason: `Could not mint ${record.name}: ${error.reason}`,
          })
      )
    );

    return record.name;
  }
);

export const pendingLine = (name: string) =>
  Effect.gen(function* printPending() {
    if (Option.isNone(yield* t3Thread)) {
      return;
    }

    const peeked = yield* (yield* Inbox).peek();

    const count = `${peeked.messages.length}${peeked.hasMore === true ? "+" : ""}`;

    yield* Console.error(
      `🐀 T3 ${name} · ${count} unread held for this thread · read with: ${HOLD_COMMAND}`
    );
  }).pipe(Effect.timeout("3 seconds"), Effect.ignore);
