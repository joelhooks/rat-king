import { Settings } from "@rat-king/ratking-client/config";
import { canonicalName } from "@rat-king/ratking-client/name";
import { Inbox, NotDelivered } from "@rat-king/ratking-client/ratking";
import {
  deriveRecord,
  enrolAndMint,
} from "@rat-king/ratking-client/t3-enrollment";
import { Config, Console, Context, Effect, Option } from "effect";

import { Usage } from "./faults.ts";

export const HOLD_COMMAND = "ratking inbox --hold";

export const Cwd = Context.Reference<string>("ratking-cli/Cwd", {
  defaultValue: () => process.cwd(),
});

export const t3Thread = Config.option(Config.String("T3CODE_THREAD_ID")).pipe(
  Effect.map(Option.map((thread) => thread.trim())),
  Effect.map(Option.filter((thread) => thread !== "")),
  Effect.orElseSucceed(() => Option.none<string>())
);

const ratkingName = Config.option(Config.String("RATKING_NAME")).pipe(
  Effect.map(Option.filter((name) => name !== "off")),
  Effect.orElseSucceed(() => Option.none<string>())
);

export const signsAs = (thread: string, name: string) =>
  `T3 thread ${thread} signs as ${name}; desk keys stay with the desk`;

const unnamed = (thread: string, reason: string) =>
  new Usage({
    accepted:
      "a T3 thread run from its project's git checkout, named <project>/t3-<8 hex>",
    fix: `run ratking from the thread's project checkout, or ask the desk to enrol thread ${thread}`,
    reason,
  });

export const threadSigner = Effect.fn("RatkingCli.threadSigner")(
  function* threadSigner(
    thread: string,
    as: Option.Option<string>,
    sends: boolean
  ) {
    const settings = yield* Settings;
    const cwd = yield* Cwd;

    const derived = yield* deriveRecord(thread, cwd).pipe(
      Effect.mapError((error) => unnamed(thread, error.reason))
    );

    const own = derived.record.name;

    const asked = [
      ["--as", as],
      ["RATKING_NAME", yield* ratkingName],
    ] as const;

    for (const [source, other] of asked) {
      if (
        Option.isSome(other) &&
        canonicalName(settings.reserved, other.value) !== own
      ) {
        return yield* new Usage({
          accepted: `no --as and no RATKING_NAME, or exactly ${own}`,
          fix: `drop ${source}; ratking signs as ${own} in this thread`,
          reason: signsAs(derived.thread, own),
        });
      }
    }

    if (!sends) {
      return own;
    }

    const minted = yield* enrolAndMint(thread, cwd).pipe(
      Effect.mapError(
        (error) =>
          new NotDelivered({ code: "NoIdentity", reason: error.reason })
      )
    );

    return minted.record.name;
  }
);

export const pendingLine = (name: string, json: boolean) =>
  Effect.gen(function* printPending() {
    if (json || Option.isNone(yield* t3Thread)) {
      return;
    }

    const peeked = yield* (yield* Inbox).peek();

    const count = `${peeked.messages.length}${peeked.hasMore === true ? "+" : ""}`;

    yield* Console.error(
      `🐀 T3 ${name} · ${count} unread held for this thread · read with: ${HOLD_COMMAND}`
    );
  }).pipe(Effect.timeout("1 second"), Effect.ignore);
