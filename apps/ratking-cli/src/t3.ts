import { Settings } from "@rat-king/ratking-client/config";
import { canonicalName } from "@rat-king/ratking-client/name";
import { Inbox, NotDelivered } from "@rat-king/ratking-client/ratking";
import type { Located } from "@rat-king/ratking-client/ratking";
import {
  deriveRecord,
  enrolAndMint,
  isThreadName,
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

const guardedName = Effect.fn("RatkingCli.guardedName")(function* guardedName(
  thread: string,
  as: Option.Option<string>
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

  return own;
});

export const threadSigner = Effect.fn("RatkingCli.threadSigner")(
  function* threadSigner(
    thread: string,
    as: Option.Option<string>,
    sends: boolean
  ) {
    const own = yield* guardedName(thread, as);

    if (!sends) {
      return own;
    }

    const minted = yield* enrolAndMint(thread, yield* Cwd).pipe(
      Effect.mapError(
        (error) =>
          new NotDelivered({ code: "NoIdentity", reason: error.reason })
      )
    );

    return minted.record.name;
  }
);

const projectOf = (name: string) => name.slice(0, name.indexOf("/"));

const successorRefusal = (own: string, successor: string) =>
  new Usage({
    accepted: `no --successor, or another T3 thread name in ${projectOf(own)}`,
    fix: `ratking retire --as ${own}`,
    reason: `T3 thread name ${own} cannot hand its mail to ${successor}; only another thread in the same project may succeed it`,
  });

export const threadGuard = (
  name: string,
  successor: Option.Option<string> = Option.none()
) =>
  t3Thread.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(name),
        onSome: (thread) =>
          Effect.gen(function* guardRetire() {
            const own = yield* guardedName(thread, Option.some(name));

            if (Option.isNone(successor)) {
              return own;
            }

            const next = canonicalName(
              (yield* Settings).reserved,
              successor.value
            );

            if (
              next === own ||
              !isThreadName(next) ||
              projectOf(next) !== projectOf(own)
            ) {
              return yield* Effect.fail(successorRefusal(own, next));
            }

            return own;
          }),
      })
    )
  );

export const requireMinted = (located: Located) =>
  located.held
    ? Effect.void
    : Effect.fail(
        new Usage({
          accepted: "a T3 thread name that a send has minted on this machine",
          fix: `ratking send --to <desk> --summary "..." --body "..." mints ${located.name}`,
          reason: `T3 thread name ${located.name} has no key yet; send once first to mint it`,
        })
      );

const OPERATOR = new Set([
  "identity",
  "provision",
  "unretire",
  "retired",
  "traffic",
  "seed-name-state",
  "retired-import",
  "snapshot",
  "resolve",
]);

const VALUED_GLOBALS = new Set(["--log-level", "--completions"]);

export const subcommandOf = (args: readonly string[]) => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (arg === "--") {
      return args[index + 1] ?? "";
    }

    if (VALUED_GLOBALS.has(arg)) {
      index += 1;
    } else if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return "";
};

export const operatorInThread = (args: readonly string[]) => {
  const subcommand = subcommandOf(args);

  return (
    OPERATOR.has(subcommand) ||
    (subcommand === "retire" &&
      !args.some((arg) => arg === "--as" || arg.startsWith("--as=")))
  );
};

export const operatorRefusal = (thread: string) =>
  new Usage({
    accepted: "operator commands run by the desk, outside T3 threads",
    fix: "ask the project's desk to run it",
    reason: `T3 thread ${thread} cannot use operator authority; desk keys stay with the desk`,
  });

const pendingText = (name: string, count: string) =>
  `🐀 T3 ${name} · ${count} unread held for this thread · read with: ${HOLD_COMMAND}`;

export const pendingLine = (name: string, json: boolean) =>
  Effect.gen(function* printPending() {
    if (json || Option.isNone(yield* t3Thread)) {
      return;
    }

    const peeked = yield* (yield* Inbox)
      .peek()
      .pipe(Effect.timeout("1 second"), Effect.option);

    yield* Console.error(
      Option.match(peeked, {
        onNone: () =>
          `🐀 T3 ${name} · pending: unavailable · read with: ${HOLD_COMMAND}`,
        onSome: (found) =>
          pendingText(
            name,
            `${found.messages.length}${found.hasMore === true ? "+" : ""}`
          ),
      })
    );
  }).pipe(Effect.ignore);
