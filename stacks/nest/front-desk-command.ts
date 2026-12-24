import {
  Clock,
  Config,
  Console,
  Data,
  Effect,
  Logger,
  Schema,
  Stdio,
  Stream,
} from "effect";

import {
  SendOutcomes,
  SUMMARY_MAX,
} from "../../packages/mailbox-client/src/index.ts";
import type { SendOutcome } from "../../packages/mailbox-client/src/index.ts";
import {
  loadSettings,
  Settings,
} from "../../packages/ratking-client/src/config.ts";
import { directoryLayer } from "../../packages/ratking-client/src/directory.ts";
import { AgentName } from "../../packages/ratking-client/src/name.ts";
import { PayloadJson } from "../../packages/ratking-client/src/payload.ts";
import { secretStoreLayer } from "../../packages/ratking-client/src/secrets.ts";
import {
  CredentialSlot,
  secretSource,
} from "../../packages/ratking-client/src/systemd-credentials.ts";
import {
  frontDeskFallbacks,
  frontDeskJournalHealth,
  frontDeskRefused as refused,
  frontDeskReviewReason,
  withFrontDeskJournal,
} from "./front-desk-journal.ts";
import type {
  FrontDeskFallback,
  FrontDeskPending,
} from "./front-desk-journal.ts";
import { prepareScript } from "./send.ts";
import { FleetError } from "./stage-config.ts";

const Payload = Schema.Struct({
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(24_576)),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  quiet: Schema.Boolean,
  summary: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SUMMARY_MAX)
  ),
  to: Schema.optionalKey(Schema.Json),
});

export const readFrontDeskInput = Effect.fn("Nest.frontDeskInput")(
  function* readInput<E, R>(input: Stream.Stream<Uint8Array, E, R>) {
    const bytes = new Uint8Array(65_536);
    let used = 0;

    yield* Stream.runForEach(input, (chunk) =>
      Effect.gen(function* append() {
        if (used + chunk.byteLength > bytes.byteLength) {
          return yield* refused();
        }

        bytes.set(chunk, used);
        used += chunk.byteLength;

        return yield* Effect.void;
      })
    );

    const text = yield* Effect.try({
      catch: refused,
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(0, used)
        ),
    });

    return yield* Schema.decodeEffect(Schema.fromJsonString(Payload))(text, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(refused));
  }
);

export const frontDeskCauses = {
  config: "config var missing",
  lookup: "recipient lookup failed",
  noEncryptionKey: "recipient lacks an encryption key",
  noIdentity: "signer has no identity",
  receipt: "receipt did not match",
  timeout: "timed out",
  uncertain: "send outcome uncertain",
  unknownRecipient: "recipient unknown",
} as const;

class BeforeSend extends Data.TaggedError("FrontDeskBeforeSend")<{
  readonly cause: string | undefined;
  readonly inner: string | undefined;
}> {}

const Refusal = Schema.Struct({
  _tag: Schema.Literal("Refused"),
  code: Schema.String,
});

const isRefusal = Schema.is(Refusal);

const isPublic = Schema.is(FleetError);

const refusalCauses = new Map<string, string>([
  ["NoIdentity", frontDeskCauses.noIdentity],
  ["UnknownName", frontDeskCauses.unknownRecipient],
]);

const beforeSendCauses = new Map<string, string>([
  ["ConfigError", frontDeskCauses.config],
  ["NotConfigured", frontDeskCauses.config],
  ["Uncertain", frontDeskCauses.lookup],
]);

const beforeSend = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>
) =>
  effect.pipe(
    Effect.mapError((failure) =>
      isPublic(failure) || failure instanceof BeforeSend
        ? failure
        : new BeforeSend({
            cause: isRefusal(failure)
              ? refusalCauses.get(failure.code)
              : beforeSendCauses.get(failure._tag),
            inner: failure._tag,
          })
    )
  );

const prepareDelivery = Effect.fn("Nest.prepareFrontDeskDelivery")(
  function* prepareDelivery(to: string) {
    const as = yield* Config.schema(
      CredentialSlot,
      "RAT_KING_FRONT_DESK_SIGNER"
    );

    const cc = yield* Config.schema(AgentName, "RAT_KING_FRONT_DESK_CC");

    const prepared = yield* prepareScript({ as, cc: [cc], to });
    const [, copy] = prepared.targets;

    if (copy === undefined) {
      return yield* refused();
    }

    if (
      !prepared.targets.every(({ did, document }) =>
        document.keyAgreement.includes(`${did}#encryption`)
      )
    ) {
      return yield* new BeforeSend({
        cause: frontDeskCauses.noEncryptionKey,
        inner: undefined,
      });
    }

    return { ...prepared, copy };
  },
  beforeSend
);

type Delivery = Effect.Success<ReturnType<typeof prepareDelivery>>;

type Route = Pick<FrontDeskPending, "fallback" | "to">;

const isAgentName = Schema.is(AgentName);

const requestedRoute = Effect.fn("Nest.frontDeskRoute")(
  function* requestedRoute({
    to,
  }: typeof Payload.Type): Effect.fn.Return<Route> {
    if (to === undefined) {
      return {};
    }

    const allowed = yield* Config.String("RAT_KING_FRONT_DESK_ALLOW").pipe(
      Effect.orElseSucceed(() => "")
    );

    const name = allowed
      .split(",")
      .map((entry) => entry.trim())
      .find((entry) => entry === to);

    return isAgentName(name)
      ? { to: name }
      : { fallback: frontDeskFallbacks.notAllowed };
  }
);

const beforeSendFallbacks = new Map<string | undefined, FrontDeskFallback>([
  [frontDeskCauses.lookup, frontDeskFallbacks.lookup],
  [frontDeskCauses.noEncryptionKey, frontDeskFallbacks.noEncryptionKey],
  [frontDeskCauses.unknownRecipient, frontDeskFallbacks.unknownRecipient],
]);

const fallbackOf = ({ fallback, to }: Route) =>
  fallback ?? (to === undefined ? frontDeskFallbacks.notPassed : undefined);

const routeOf = ({ fallback, to }: Route): Route => {
  if (fallback !== undefined) {
    return { fallback };
  }

  return to === undefined ? {} : { to };
};

const receiptOf = (messageId: string, route: Route) => {
  const fallback = fallbackOf(route);

  return fallback === undefined
    ? { messageId, ok: true }
    : { fallback, messageId, ok: true };
};

const answeredAfterReplayCheck = "Retired";

const provesNeverAccepted = (outcome: SendOutcome, firstAttempt: boolean) =>
  SendOutcomes.$match(outcome, {
    Accepted: () => false,
    NotAttempted: () => firstAttempt,
    Rejected: ({ error }) =>
      firstAttempt || error.error === answeredAfterReplayCheck,
    Uncertain: () => false,
  });

interface Notice {
  readonly hash: string;
  readonly payload: typeof Payload.Type;
}

const sealDelivery = Effect.fn("Nest.sealFrontDeskDelivery")(
  function* sealDelivery(
    { client, copy, from, primary }: Delivery,
    { hash, payload }: Notice,
    route: Route
  ) {
    const fallback = fallbackOf(route);

    const note =
      fallback === undefined
        ? ""
        : `\n\nFallback: sent to ${primary.name}. Reason: ${fallback}.`;

    const body = yield* Schema.encodeEffect(PayloadJson)({
      body: `${payload.body}${note}`,
      cc: [copy.name],
      from,
      kind: "message",
      summary: payload.summary,
      to: primary.name,
    });

    const sealed = yield* client.seal(primary.did, body, { encrypt: true });
    const carbon = yield* client.sealCopy(sealed, copy.did);

    return {
      ...routeOf(route),
      copy: carbon,
      hash,
      primary: sealed,
      step: "prepared" as const,
    };
  }
);

interface Opened {
  readonly delivery: Delivery;
  readonly row: FrontDeskPending;
}

const openRoute = Effect.fn("Nest.openFrontDeskRoute")(function* openRoute(
  notice: Notice,
  name: string,
  route: Route
) {
  const delivery = yield* prepareDelivery(name);
  const row = yield* sealDelivery(delivery, notice, route);

  return { delivery, row };
});

const timeLeftForFallback = Effect.timeoutOrElse({
  duration: "4 seconds",
  orElse: () =>
    Effect.fail(
      new BeforeSend({ cause: frontDeskCauses.lookup, inner: "TimeoutError" })
    ),
});

const openDelivery = Effect.fn("Nest.openFrontDeskDelivery")(
  function* openDelivery(notice: Notice, home: string, route: Route) {
    if (route.to === undefined || route.to === home) {
      return yield* openRoute(notice, home, route);
    }

    return yield* openRoute(notice, route.to, route).pipe(
      timeLeftForFallback,
      Effect.catch((error) => {
        const known =
          error instanceof BeforeSend
            ? beforeSendFallbacks.get(error.cause)
            : undefined;

        return openRoute(notice, home, {
          fallback: known ?? frontDeskFallbacks.unusable,
        });
      })
    );
  }
);

const requireReceipt = (
  envelope: Parameters<Delivery["client"]["send"]>[0],
  sent: Effect.Success<ReturnType<Delivery["client"]["send"]>>
) => {
  if (!SendOutcomes.$is("Accepted")(sent)) {
    return Console.error(
      `${refused().reason}: ${frontDeskCauses.uncertain} (${sent._tag})`
    ).pipe(Effect.andThen(Effect.fail(refused())));
  }

  return sent.receipt.message.messageId === envelope.aad.messageId &&
    sent.receipt.message.senderDid === envelope.aad.senderDid &&
    sent.receipt.recipientDid === envelope.aad.recipientDid
    ? Effect.void
    : Console.error(`${refused().reason}: ${frontDeskCauses.receipt}`).pipe(
        Effect.andThen(Effect.fail(refused()))
      );
};

export const sendFrontDesk = Effect.fn("Nest.frontDeskSend")(
  function* frontDeskSend(payload: typeof Payload.Type) {
    const settings = yield* Settings;

    return yield* withFrontDeskJournal(
      settings.state,
      payload.id,
      ({ read, sign, write }) =>
        Effect.gen(function* deliver() {
          const hash = yield* sign(
            JSON.stringify([
              payload.id,
              payload.summary,
              payload.body,
              payload.quiet,
            ])
          );

          const prior = yield* read;

          if (prior !== null && prior.hash !== hash) {
            return yield* new FleetError({ reason: frontDeskReviewReason });
          }

          if (prior?.step === "done") {
            return receiptOf(prior.messageId, prior);
          }

          const home = yield* beforeSend(
            Config.schema(AgentName, "RAT_KING_FRONT_DESK_TO")
          );

          const start = (route: Route) =>
            openDelivery({ hash, payload }, home, route).pipe(
              Effect.tap(({ row }) => write(row))
            );

          const submit = ({ delivery, row }: Opened) =>
            delivery.client.send(row.primary, {
              wakeReason: payload.quiet ? "quiet" : "to",
              woke: !payload.quiet,
            });

          const resumed = prior !== null && prior.step !== "primary-refused";

          let opened: Opened = resumed
            ? {
                delivery: yield* prepareDelivery(prior.to ?? home),
                row: prior,
              }
            : yield* start(prior ?? (yield* requestedRoute(payload)));

          if (
            opened.row.primary.aad.recipientDid !==
              opened.delivery.primary.did ||
            opened.row.copy.aad.recipientDid !== opened.delivery.copy.did
          ) {
            return yield* refused();
          }

          if (opened.row.step === "prepared") {
            let sent = yield* submit(opened);
            const { to } = opened.row;

            if (
              to !== undefined &&
              to !== home &&
              provesNeverAccepted(sent, !resumed)
            ) {
              const fallback = frontDeskFallbacks.refused;
              yield* write({ fallback, hash, step: "primary-refused" });
              opened = yield* start({ fallback });
              sent = yield* submit(opened);
            }

            yield* requireReceipt(opened.row.primary, sent);
            yield* write({ ...opened.row, step: "primary-accepted" });
          }

          const { delivery, row } = opened;

          const copied = yield* delivery.client.send(row.copy, {
            wakeReason: "cc",
            woke: false,
          });

          yield* requireReceipt(row.copy, copied);

          const { messageId } = row.primary.aad;
          yield* write({
            ...routeOf(row),
            completedAt: yield* Clock.currentTimeMillis,
            hash,
            messageId,
            step: "done",
          });

          return receiptOf(messageId, row);
        }).pipe(Effect.scoped)
    );
  }
);

const errorTag = (tag: string) =>
  /^[A-Z][A-Za-z]{0,39}$/u.test(tag) ? tag : "Unknown";

const afterSendCauses = new Map<string, string>([
  ["TimeoutError", frontDeskCauses.timeout],
  ["Uncertain", frontDeskCauses.uncertain],
]);

export const frontDeskFailureLine = (error: {
  readonly _tag: string;
}): string | undefined => {
  if (isPublic(error)) {
    return undefined;
  }

  const known =
    error instanceof BeforeSend
      ? { cause: error.cause, inner: error.inner }
      : { cause: afterSendCauses.get(error._tag), inner: error._tag };

  const cause = known.cause === undefined ? "" : `: ${known.cause}`;

  const tag = known.inner === undefined ? "" : ` (${errorTag(known.inner)})`;

  return `${refused().reason}${cause}${tag}`;
};

const reportFailure = (error: { readonly _tag: string }) => {
  const line = frontDeskFailureLine(error);

  return line === undefined ? Effect.void : Console.error(line);
};

const publicError = (error: { readonly _tag: string }) =>
  isPublic(error) ? error : refused();

export const frontDeskServiceHealth = Effect.gen(
  function* readFrontDeskHealth() {
    if ((yield* beforeSend(secretSource)) !== "systemd") {
      return yield* refused();
    }

    const { state } = yield* beforeSend(loadSettings());
    const result = yield* frontDeskJournalHealth(state);

    return yield* Console.log(
      JSON.stringify({ ...result, service: "front-desk" })
    );
  }
).pipe(
  Effect.timeout("5 seconds"),
  Effect.tapError(reportFailure),
  Effect.mapError(publicError)
);

export const frontDeskCommand = (argv: readonly string[]) =>
  Effect.gen(function* relay() {
    if (argv.length !== 1 || argv[0] !== "--stdin") {
      return yield* new FleetError({
        reason: "Expected ops-front-desk-send --stdin",
      });
    }

    if ((yield* beforeSend(secretSource)) !== "systemd") {
      return yield* refused();
    }

    const payload = yield* Stdio.Stdio.use((stdio) =>
      readFrontDeskInput(stdio.stdin)
    );

    const settings = yield* beforeSend(loadSettings());

    const receipt = yield* sendFrontDesk(payload).pipe(
      Effect.provide([directoryLayer, secretStoreLayer]),
      Effect.provideService(Settings, settings)
    );

    return yield* Console.log(JSON.stringify(receipt));
  }).pipe(
    Effect.provide(Logger.layer([])),
    Effect.timeout("12 seconds"),
    Effect.tapError(reportFailure),
    Effect.mapError(publicError)
  );
