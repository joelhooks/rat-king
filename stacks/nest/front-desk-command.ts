import {
  Clock,
  Config,
  Console,
  Data,
  Duration,
  Effect,
  Logger,
  Schema,
  Stdio,
  Stream,
} from "effect";

import {
  ownIdentity,
  prepare,
  SendOutcomes,
  SUMMARY_MAX,
} from "../../packages/mailbox-client/src/index.ts";
import type {
  MailboxClientError,
  PeerDocument,
  SendOutcome,
} from "../../packages/mailbox-client/src/index.ts";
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
import { leaseScriptIdentity, prepareScript } from "./send.ts";
import { FleetError } from "./stage-config.ts";

const BODY_MAX = 24_576;

const Payload = Schema.Struct({
  body: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BODY_MAX)
  ),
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
  copyLookup: "copy lookup failed",
  copyNoEncryptionKey: "copy lacks an encryption key",
  copyUnknown: "copy unknown",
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

const signerSlot = Config.schema(CredentialSlot, "RAT_KING_FRONT_DESK_SIGNER");

const prepareTarget = Effect.fn("Nest.prepareFrontDeskTarget")(
  function* prepareTarget(name: string, lookupCutoff?: Duration.Input) {
    const { from, primary } = yield* prepareScript({
      as: yield* signerSlot,
      cc: [],
      lookupCutoff,
      to: name,
    });

    if (!primary.document.keyAgreement.includes(`${primary.did}#encryption`)) {
      return yield* new BeforeSend({
        cause: frontDeskCauses.noEncryptionKey,
        inner: undefined,
      });
    }

    return { ...primary, from };
  },
  beforeSend
);

type Target = Effect.Success<ReturnType<typeof prepareTarget>>;

const copyCauses = new Map<string | undefined, string>([
  [frontDeskCauses.lookup, frontDeskCauses.copyLookup],
  [frontDeskCauses.noEncryptionKey, frontDeskCauses.copyNoEncryptionKey],
  [frontDeskCauses.unknownRecipient, frontDeskCauses.copyUnknown],
]);

const prepareCopy = (name: string) =>
  prepareTarget(name).pipe(
    Effect.mapError((failure) =>
      failure instanceof BeforeSend
        ? new BeforeSend({
            cause: copyCauses.get(failure.cause) ?? failure.cause,
            inner: failure.inner,
          })
        : failure
    )
  );

const signerClient = Effect.fn("Nest.frontDeskSignerClient")(
  function* signerClient(peers: readonly PeerDocument[]) {
    const settings = yield* Settings;
    const identity = yield* leaseScriptIdentity(yield* signerSlot);

    return yield* prepare({
      endpoint: settings.endpoint,
      own: yield* ownIdentity(identity),
      peers,
      serviceDid: settings.serviceDid,
    });
  },
  beforeSend
);

type SignerClient = Effect.Success<ReturnType<typeof signerClient>>;

interface Delivery {
  readonly client: SignerClient;
  readonly copy: Target | null;
  readonly primary: Target;
}

type Route = Pick<FrontDeskPending, "fallback" | "to">;

type Start = Route & { readonly single?: true };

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

const routeOf = ({ fallback, to }: Route): Route => {
  if (fallback !== undefined) {
    return { fallback };
  }

  return to === undefined ? {} : { to };
};

const receiptOf = (messageId: string, { fallback }: Route) =>
  fallback === undefined
    ? { messageId, ok: true }
    : { fallback, messageId, ok: true };

const answeredAfterReplayCheck = "Retired";

const recipientNotRegistered = (error: MailboxClientError) =>
  error.status === 404 && error.error === "NotRegistered";

const provesNeverAccepted = (outcome: SendOutcome, firstAttempt: boolean) =>
  SendOutcomes.$is("Rejected")(outcome) &&
  (outcome.error.error === answeredAfterReplayCheck ||
    (firstAttempt && recipientNotRegistered(outcome.error)));

interface Notice {
  readonly hash: string;
  readonly payload: typeof Payload.Type;
}

const splitSurrogate = /[\uD800-\uDBFF]$/u;

const withNote = (body: string, note: string) => {
  if (body.length + note.length <= BODY_MAX) {
    return `${body}${note}`;
  }

  const end = `\n[trimmed]${note}`;

  return `${body.slice(0, BODY_MAX - end.length).replace(splitSurrogate, "")}${end}`;
};

const sealDelivery = Effect.fn("Nest.sealFrontDeskDelivery")(
  function* sealDelivery(
    { client, copy, primary }: Delivery,
    { hash, payload }: Notice,
    route: Route
  ) {
    const note =
      route.fallback === undefined
        ? ""
        : `\n\nFallback: sent to ${primary.name}. Reason: ${route.fallback}.`;

    const body = yield* Schema.encodeEffect(PayloadJson)({
      body: withNote(payload.body, note),
      cc: copy === null ? [] : [copy.name],
      from: primary.from,
      kind: "message",
      summary: payload.summary,
      to: primary.name,
    });

    const sealed = yield* client.seal(primary.did, body, { encrypt: true });

    const carbon =
      copy === null ? null : yield* client.sealCopy(sealed, copy.did);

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
  readonly client: SignerClient;
  readonly row: FrontDeskPending;
}

const LOOKUP_CUTOFF = Duration.seconds(4);

const requireSigner = Effect.fn("Nest.requireFrontDeskSigner")(
  function* requireSigner(peer: string) {
    const client = yield* signerClient([]);

    const unregistered = yield* client.refresh(peer).pipe(
      Effect.timeout(LOOKUP_CUTOFF),
      Effect.as(false),
      Effect.catch((error) =>
        Effect.succeed("status" in error && error.status === 401)
      )
    );

    if (unregistered) {
      return yield* new BeforeSend({
        cause: frontDeskCauses.noIdentity,
        inner: "NotRegistered",
      });
    }

    return yield* Effect.void;
  }
);

const openDelivery = Effect.fn("Nest.openFrontDeskDelivery")(
  function* openDelivery(notice: Notice, home: string, route: Start) {
    const cc = yield* beforeSend(
      Config.schema(AgentName, "RAT_KING_FRONT_DESK_CC")
    );

    const copy =
      route.single === true || route.to === cc ? null : yield* prepareCopy(cc);

    const open = Effect.fn("Nest.openFrontDeskRoute")(function* open(
      primary: Target,
      taken: Route
    ) {
      if (primary.did === copy?.did) {
        return yield* refused();
      }

      const client = yield* signerClient(
        copy === null ? [primary.document] : [primary.document, copy.document]
      );

      const row = yield* sealDelivery({ client, copy, primary }, notice, taken);

      return { client, row };
    });

    if (route.to === undefined || route.to === home) {
      return yield* open(yield* prepareTarget(home), route);
    }

    return yield* prepareTarget(route.to, LOOKUP_CUTOFF).pipe(
      Effect.flatMap((primary) => open(primary, route)),
      Effect.catch((error) => {
        const known =
          error instanceof BeforeSend
            ? beforeSendFallbacks.get(error.cause)
            : undefined;

        const checkSigner = (peer: Target | null) =>
          peer !== null && known === frontDeskFallbacks.unknownRecipient
            ? requireSigner(peer.did)
            : Effect.void;

        return checkSigner(copy).pipe(
          Effect.andThen(prepareTarget(home)),
          Effect.tap((primary) =>
            copy === null ? checkSigner(primary) : Effect.void
          ),
          Effect.flatMap((primary) =>
            open(primary, { fallback: known ?? frontDeskFallbacks.unusable })
          )
        );
      })
    );
  }
);

const requireReceipt = (
  envelope: FrontDeskPending["primary"],
  sent: SendOutcome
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

          const start = (route: Start) =>
            openDelivery({ hash, payload }, home, route).pipe(
              Effect.tap(({ row }) => write(row))
            );

          const submit = ({ client, row }: Opened) =>
            client.sendSealed(row.primary, undefined, {
              wakeReason: payload.quiet ? "quiet" : "to",
              woke: !payload.quiet,
            });

          const resumed = prior !== null && prior.step !== "primary-refused";

          let opened: Opened = resumed
            ? { client: yield* signerClient([]), row: prior }
            : yield* start(prior ?? (yield* requestedRoute(payload)));

          if (opened.row.step === "prepared") {
            let sent = yield* submit(opened);
            const { to } = opened.row;

            if (
              to !== undefined &&
              to !== home &&
              provesNeverAccepted(sent, !resumed)
            ) {
              const fallback = frontDeskFallbacks.refused;

              const retry =
                opened.row.copy === null
                  ? { fallback, single: true as const }
                  : { fallback };

              yield* write({ ...retry, hash, step: "primary-refused" });
              opened = yield* start(retry);
              sent = yield* submit(opened);
            }

            yield* requireReceipt(opened.row.primary, sent);
            yield* write({ ...opened.row, step: "primary-accepted" });
          }

          const { client, row } = opened;

          if (row.copy !== null) {
            const copied = yield* client.sendSealed(row.copy, undefined, {
              wakeReason: "cc",
              woke: false,
            });

            yield* requireReceipt(row.copy, copied);
          }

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
