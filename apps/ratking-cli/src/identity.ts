import { Settings } from "@rat-king/ratking-client/config";
import { Directory } from "@rat-king/ratking-client/directory";
import { Whoami } from "@rat-king/ratking-client/operations";
import {
  outboxLine,
  unreadableLine,
} from "@rat-king/ratking-client/outbox-view";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import { Clock, Effect, Option, Result } from "effect";
import { Command } from "effect/cli";

import { inheritedName } from "./harness.ts";
import type { Report } from "./output.ts";
import { failureNotice, holderLine } from "./render.ts";
import { conclude, commonFlags, resolveSigner } from "./session.ts";
import { pendingLine, t3Thread } from "./t3.ts";

export const whoamiCommand = Command.make(Whoami.name, commonFlags, (args) =>
  conclude(
    Whoami.name,
    args,
    Effect.gen(function* whoami() {
      const inbox = yield* Inbox;

      const { name } = yield* resolveSigner(args.as, Whoami.name);

      const located = yield* inbox.locate(name);

      const me = located.held
        ? Option.some(yield* inbox.attach(located.name))
        : Option.none();

      const holder = me.pipe(Option.isSome)
        ? yield* inbox.holder
        : Option.none();

      if (Option.isSome(me)) {
        yield* pendingLine(located.name);
      }

      const { did } = Whoami.project(Option.getOrElse(me, () => located));

      return {
        document: {
          did,
          key: { held: located.held, source: `secret:${located.secret}` },
          lease: Option.match(holder, {
            onNone: () => null,
            onSome: (value) => value,
          }),
          name: located.name,
        },
        lines: [
          `🐀 whoami ${located.name} · ${did} · key ${located.held ? `secret:${located.secret}` : "none on this machine"} · ${located.held ? holderLine(holder) : "lease unknown without a key"}`,
        ],
      } satisfies Report;
    })
  )
).pipe(
  Command.withDescription(
    "Print the name, DID, key source and current lease holder."
  )
);

interface Check {
  readonly check: string;
  readonly detail: string;
  readonly ok: boolean;
}

const nameChecks = Effect.fn("RatkingCli.nameChecks")(function* nameChecks(
  name: string
) {
  const inbox = yield* Inbox;
  const located = yield* inbox.locate(name).pipe(Effect.option);
  const held = Option.exists(located, (value) => value.held);

  const key: Check = {
    check: "key",
    detail: Option.match(located, {
      onNone: () => `${name} is not a valid name`,
      onSome: (value) =>
        value.held
          ? `secret:${value.secret} present`
          : `no secret ${value.secret} on this machine`,
    }),
    ok: held,
  };

  if (!held) {
    return [key];
  }

  yield* inbox.attach(name).pipe(Effect.ignore);

  const reached = yield* inbox.holder.pipe(Effect.result);

  const mailbox: Check = Result.isSuccess(reached)
    ? { check: "mailbox", detail: holderLine(reached.success), ok: true }
    : { check: "mailbox", detail: reached.failure.reason, ok: false };

  const { outbox, outboxUnreadable } = yield* RatKing.use(
    (ratking) => ratking.status
  );

  const now = yield* Clock.currentTimeMillis;

  const parked: Check = {
    check: "outbox",
    detail:
      outbox === undefined
        ? unreadableLine(outboxUnreadable ?? "no outbox state for this name")
        : Option.getOrElse(outboxLine(outbox, now), () => "empty"),
    ok:
      outbox !== undefined &&
      outbox.queued === 0 &&
      outbox.receiptRepairs === 0,
  };

  return [key, mailbox, parked];
});

export const doctorCommand = Command.make("doctor", commonFlags, (args) =>
  conclude(
    "doctor",
    args,
    Effect.gen(function* doctor() {
      const hasSigner =
        Option.isSome(args.as) ||
        Option.isSome(yield* t3Thread) ||
        (yield* inheritedName) !== undefined;

      const name = hasSigner
        ? (yield* resolveSigner(args.as, "inspect")).name
        : undefined;

      const settings = yield* Settings;
      const directory = yield* Directory;
      const store = yield* SecretStore;
      const names = yield* directory.list;

      const listed = yield* store.exists("rat-king-doctor-probe").pipe(
        Effect.map(() => true),
        Effect.orElseSucceed(() => false)
      );

      const checks: readonly Check[] = [
        {
          check: "config",
          detail: `endpoint ${settings.endpoint}, state ${settings.state}`,
          ok: true,
        },
        {
          check: "directory",
          detail: `${names.length} names: ${names.map((entry) => entry.name).join(", ")}`,
          ok: names.length > 0,
        },
        {
          check: "secret-store",
          detail: listed
            ? "list answered"
            : `${settings.secretsCommand} did not answer`,
          ok: listed,
        },
        ...(name === undefined ? [] : yield* nameChecks(name)),
      ];

      const mailbox = checks.find(
        (entry) => entry.check === "mailbox" && !entry.ok
      );

      return {
        document: { checks, ok: checks.every((entry) => entry.ok) },
        lines: [
          `🐀 doctor · ${checks.every((entry) => entry.ok) ? "ok" : "problems"}`,
          ...checks.map(
            (entry) =>
              `${entry.ok ? "✓" : "✗"} ${entry.check} · ${entry.detail}`
          ),
          ...failureNotice(
            "doctor",
            "Uncertain",
            mailbox?.detail ?? "",
            yield* Clock.currentTimeMillis
          ),
        ],
      } satisfies Report;
    })
  )
).pipe(
  Command.withDescription(
    "Check config, directory, secret store, key and mailbox reachability."
  )
);
