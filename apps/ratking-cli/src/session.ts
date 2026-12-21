import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { Settings, settingsLayer } from "@rat-king/ratking-client/config";
import type { NotConfigured } from "@rat-king/ratking-client/config";
import { directoryLayer } from "@rat-king/ratking-client/directory";
import { ensureIdentity } from "@rat-king/ratking-client/identity";
import { issuerLayer } from "@rat-king/ratking-client/issuer";
import { provisionLabel } from "@rat-king/ratking-client/name";
import * as Outbox from "@rat-king/ratking-client/outbox";
import { ProcessProbe } from "@rat-king/ratking-client/process-probe";
import {
  Inbox,
  NotDelivered,
  ratKingLayer,
} from "@rat-king/ratking-client/ratking";
import type { Attached } from "@rat-king/ratking-client/ratking";
import { senderSession } from "@rat-king/ratking-client/receipt-ledger";
import { secretStoreLayer } from "@rat-king/ratking-client/secrets";
import { Context, Effect, Layer, Option, Path } from "effect";
import type { Duration, FileSystem } from "effect";
import { Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { Usage } from "./faults.ts";
import type { Fault } from "./faults.ts";
import { harnessSelection, inheritedName, shellSession } from "./harness.ts";
import { emit, refuse } from "./output.ts";
import type { Report } from "./output.ts";
import { pendingLine, t3Thread, threadSigner } from "./t3.ts";

export const clientLayer = ratKingLayer.pipe(
  Layer.provideMerge(issuerLayer),
  Layer.provideMerge(secretStoreLayer),
  Layer.provideMerge(directoryLayer),
  Layer.provideMerge(settingsLayer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
);

export const toggle = (name: string) =>
  Flag.Boolean(name).pipe(Flag.withDefault(false));

export type ClientServices = Layer.Success<typeof clientLayer>;

export const Wiring = Context.Reference<
  Layer.Layer<ClientServices, NotConfigured>
>("ratking-cli/Wiring", { defaultValue: () => clientLayer });

export const commonFlags = {
  as: Flag.String("as").pipe(Flag.optional),
  json: toggle("json"),
};

export interface Common {
  readonly as: Option.Option<string>;
  readonly json: boolean;
}

type NameUse = "send" | "attach" | "peek" | "hold" | "whoami" | "inspect";

export const resolveSigner = Effect.fn("RatkingCli.resolveSigner")(
  function* resolveSigner(as: Option.Option<string>, use: NameUse) {
    const thread = yield* t3Thread;

    if (Option.isSome(thread)) {
      const name = yield* threadSigner(thread.value, as, use !== "inspect");

      return { derived: false, name };
    }

    const env = yield* inheritedName;

    const selected = yield* harnessSelection(env, as);

    if (selected !== null) {
      const { derived, name } = selected;

      if (derived && use === "hold") {
        return yield* new Usage({
          accepted: "a reader name that is not send-only",
          fix: "drop --hold to peek without taking a reader lease",
          reason: `${name} is a send-only harness name`,
        });
      }

      if (derived && use === "send") {
        yield* ensureIdentity(name).pipe(
          Effect.mapError(
            (failure) =>
              new NotDelivered({
                code: "NoIdentity",
                reason: `Could not mint ${name}: ${failure.reason}`,
              })
          )
        );
      }

      return selected;
    }

    if (Option.isSome(as)) {
      return { derived: false, name: as.value };
    }

    if (env !== undefined) {
      return { derived: false, name: env };
    }

    return yield* new Usage({
      accepted:
        "--as <name> for a name whose key this machine holds, or RATKING_NAME",
      fix: "ratking whoami --as <name>",
      reason: "No Rat King name: neither --as nor RATKING_NAME is set",
    });
  }
);

export const groundOf = (common: Common) =>
  t3Thread.pipe(
    Effect.map((thread) => ({
      as: Option.getOrElse(common.as, () => "<name>"),
      thread: Option.isSome(thread),
    }))
  );

type RecoverSend = (
  fault: Fault
) => Effect.Effect<string, never, FileSystem.FileSystem | Path.Path>;

export const conclude = (
  command: string,
  common: Common,
  program: Effect.Effect<Report, Fault, ClientServices>,
  duration: Duration.Input = Deadline.OPERATION_MS,
  recover?: RecoverSend
) =>
  Effect.gen(function* wired() {
    return yield* program.pipe(
      Effect.provide(yield* Wiring),
      Deadline.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new NotDelivered({
              code: "Uncertain",
              reason:
                "Caller deadline exceeded; check pending/inbox before resending a dispatched message.",
            })
          ),
      })
    );
  }).pipe(
    Effect.matchEffect({
      onFailure: (fault) =>
        Effect.gen(function* failed() {
          const ground = yield* groundOf(common);

          const recovery =
            recover === undefined ? undefined : yield* recover(fault);

          yield* refuse(common.json, command, { ...ground, recovery }, fault);
        }),
      onSuccess: (report) => emit(common.json, command, report),
    })
  );

const attachedAs = <A>(
  command: string,
  common: Common,
  body: (
    me: Attached,
    prepared: A
  ) => Effect.Effect<Report, Fault, ClientServices>,
  duration: Duration.Input,
  before: Effect.Effect<A, Fault, ClientServices>,
  use: NameUse,
  recover?: RecoverSend
) =>
  conclude(
    command,
    common,
    Effect.gen(function* attachedName() {
      const prepared = yield* before;

      const inbox = yield* Inbox;

      const { derived, name } = yield* resolveSigner(common.as, use);

      if (derived && use === "peek" && !(yield* inbox.locate(name)).held) {
        return {
          document: { identity: "not-yet-minted", name },
          lines: [
            `🐀 ${name} has no key on this machine yet. The first send mints the name.`,
          ],
        } satisfies Report;
      }

      const me = yield* inbox.attach(name);

      if (use === "send") {
        const paths = Outbox.outboxPaths(
          yield* Path.Path,
          (yield* Settings).state,
          provisionLabel(me.name)
        );

        yield* Outbox.repairReceipts(paths, yield* ProcessProbe).pipe(
          Deadline.timeoutOption("1 second"),
          Effect.ignore
        );
      }

      const thread = yield* t3Thread;

      const session = Option.isSome(thread)
        ? thread.value
        : yield* shellSession;

      return yield* body(me, prepared).pipe(
        Effect.provideService(senderSession, Option.fromNullishOr(session)),
        Effect.ensuring(pendingLine(me.name))
      );
    }),
    duration,
    recover
  );

export const named = (
  command: string,
  common: Common,
  body: (me: Attached) => Effect.Effect<Report, Fault, ClientServices>,
  duration: Duration.Input = Deadline.OPERATION_MS,
  use: "attach" | "peek" | "hold" = "attach"
) => attachedAs(command, common, body, duration, Effect.void, use);

export const peeking = (
  command: string,
  common: Common,
  body: (me: Attached) => Effect.Effect<Report, Fault, ClientServices>
) => named(command, common, body, Deadline.OPERATION_MS, "peek");

export const sending = <A>(
  command: string,
  common: Common,
  before: Effect.Effect<A, Fault, ClientServices>,
  body: (
    me: Attached,
    prepared: A
  ) => Effect.Effect<Report, Fault, ClientServices>,
  duration: Duration.Input = Deadline.OPERATION_MS,
  recover?: RecoverSend
) => attachedAs(command, common, body, duration, before, "send", recover);
