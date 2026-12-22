import { Effect, Schema } from "effect";
import type { FileSystem, Path } from "effect";
import type { HttpClient } from "effect/http";

import { CliError } from "../../apps/mailbox/cli/identity.ts";
import { SecretStore } from "../../apps/mailbox/cli/secrets.ts";
import {
  Identity,
  MailboxClientError,
  ownIdentity,
  prepare,
  SendOutcomes,
} from "../../packages/mailbox-client/src/index.ts";
import type { IdentityValue } from "../../packages/mailbox-client/src/index.ts";
import {
  loadSettings,
  NotConfigured,
  Settings,
} from "../../packages/ratking-client/src/config.ts";
import {
  Directory,
  directoryLayer,
  readDirectoryEntries,
  UnknownName,
} from "../../packages/ratking-client/src/directory.ts";
import type { Resolved } from "../../packages/ratking-client/src/directory.ts";
import { isReserved } from "../../packages/ratking-client/src/name.ts";
import { encodePayload } from "../../packages/ratking-client/src/payload.ts";
import { withCredentialSettings } from "../../packages/ratking-client/src/systemd-credentials.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

const Tagged = Schema.Struct({ _tag: Schema.String });

const redact = (reason: string) =>
  reason
    .replaceAll(/[A-Za-z0-9_-]{32,}/gu, "[redacted]")
    .replaceAll(/[\r\n]/gu, " ")
    .slice(0, 240);

interface TaggedFailure {
  readonly _tag: string;
}

export const notificationDiagnostic = (failure: TaggedFailure) => {
  const tag = Schema.is(Tagged)(failure)
    ? redact(failure._tag)
    : "UnknownError";

  if (
    Schema.is(CliError)(failure) ||
    Schema.is(MailboxClientError)(failure) ||
    Schema.is(UnknownName)(failure) ||
    Schema.is(NotConfigured)(failure)
  ) {
    return `${tag}: ${redact(failure.reason)}`;
  }

  return `${tag}: boundary or transport failed; input values withheld`;
};

const step = <A, E extends TaggedFailure, R>(
  phase: string,
  effect: Effect.Effect<A, E, R>
) =>
  effect.pipe(
    Effect.mapError(
      (failure) =>
        new FleetError({
          reason: `Ship notification ${phase}: ${notificationDiagnostic(failure)}`,
        })
    )
  );

export type CompleteNotificationTargets = (
  identity: IdentityValue,
  targets: readonly Resolved[],
  missingFromSnapshot: (
    name: string
  ) => Effect.Effect<boolean, FleetError, FileSystem.FileSystem | Path.Path>
) => Effect.Effect<
  readonly Resolved[],
  FleetError,
  HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
>;

export const notificationIdentity = Effect.fn("Ship.notificationIdentity")(
  function* notificationIdentity(slot: string) {
    const store = yield* SecretStore;
    const secret = yield* step("lease", store.lease(slot));

    const identity = yield* step(
      "identity-json",
      Schema.decodeEffect(Schema.fromJsonString(Identity))(secret)
    );

    return identity;
  }
);

export const notificationDids = (directory: string) =>
  readDirectoryEntries(directory).pipe(
    Effect.map(
      (entries) =>
        new Map(
          Object.entries(entries)
            .filter(([, entry]) => entry.did === entry.document.id)
            .map(([name, entry]) => [name, entry.did])
        )
    )
  );

export const prepareShipNotification = Effect.fn("Ship.prepareNotification")(
  function* prepareShipNotification(
    config: StageConfigValue,
    text: string,
    skipUnknown?: boolean,
    completeTargets?: CompleteNotificationTargets
  ) {
    const { ship } = config;

    if (ship === undefined) {
      return yield* new FleetError({
        reason: "Ship notification config missing",
      });
    }

    const settings = yield* step(
      "settings",
      withCredentialSettings(loadSettings(), {
        HOME: config.runtime.HOME,
        RATKING_CONFIG: ship.notify.config,
      }).pipe(
        Effect.mapError((error) =>
          Schema.is(NotConfigured)(error)
            ? new NotConfigured({
                reason: error.reason.replace(
                  / at \/[\s\S]*$/u,
                  " at [path withheld]"
                ),
              })
            : new NotConfigured({
                reason: "Credential selection settings could not be read",
              })
        )
      )
    );

    const pinned = yield* step(
      "resolve",
      Effect.gen(function* resolveTargets() {
        const directory = yield* Directory;

        const listed =
          skipUnknown === true
            ? new Set(
                (yield* directory.list).flatMap(({ aliases, name }) => [
                  name,
                  ...aliases,
                ])
              )
            : undefined;

        const wanted =
          listed === undefined
            ? ship.notify.to
            : ship.notify.to.filter((name) => listed.has(name));

        const resolved = yield* Effect.all(
          wanted.map((name) =>
            directory
              .resolve(name)
              .pipe(
                Effect.catchTag("UnknownName", (error) =>
                  skipUnknown === true
                    ? Effect.succeed(null)
                    : Effect.fail(error)
                )
              )
          )
        );

        return resolved.filter((target) => target !== null);
      }).pipe(
        Effect.provide(directoryLayer),
        Effect.provideService(Settings, {
          ...settings,
          directory: ship.notify.directory,
        })
      )
    );

    const identity = yield* notificationIdentity(ship.notify.secret);

    const targets =
      completeTargets === undefined
        ? pinned
        : yield* completeTargets(identity, pinned, (name) =>
            isReserved(settings.reserved, name)
              ? Effect.succeed(false)
              : step(
                  "snapshot",
                  readDirectoryEntries(ship.notify.directory)
                ).pipe(Effect.map((entries) => !Object.hasOwn(entries, name)))
          );

    const own = yield* step("ownIdentity", ownIdentity(identity));

    const client = yield* step(
      "prepare",
      prepare({
        endpoint: config.runtime.RAT_KING_ENDPOINT,
        own,
        peers: targets.map((target) => target.document),
        serviceDid: config.runtime.RAT_KING_SERVICE_DID,
      })
    );

    const body = yield* step(
      "payload",
      encodePayload({ body: text, from: ship.notify.from, kind: "message" })
    );

    return { body, client, senderDid: identity.did, targets };
  }
);

export const shipRecipients = (
  notify: {
    readonly to: readonly string[];
    readonly quiet?: readonly string[];
  },
  routine: boolean
): readonly string[] =>
  notify.to.filter((name) => !(routine && (notify.quiet ?? []).includes(name)));

export const sendShipNotification = Effect.fn("Ship.notify")(
  function* sendShipNotification(
    config: StageConfigValue,
    text: string,
    routine: boolean
  ) {
    const { body, client, targets } = yield* prepareShipNotification(
      config,
      text
    );

    const wanted = new Set(
      config.ship === undefined
        ? []
        : shipRecipients(config.ship.notify, routine)
    );

    const recipients = targets.filter((_target, index) =>
      wanted.has(config.ship?.notify.to[index] ?? "")
    );

    for (const target of recipients) {
      const envelope = yield* step(
        `seal ${target.name}`,
        client.seal(target.did, body, { encrypt: false })
      );

      const outcome = yield* client.send(envelope);

      if (!SendOutcomes.$is("Accepted")(outcome)) {
        const detail = SendOutcomes.$match(outcome, {
          Accepted: () => "Accepted",
          NotAttempted: (value) => redact(value.reason),
          Rejected: (value) => notificationDiagnostic(value.error),
          Uncertain: (value) => notificationDiagnostic(value.error),
        });

        return yield* new FleetError({
          reason: `Ship notification send ${target.name} ${outcome._tag}: ${detail}`,
        });
      }
    }

    return yield* Effect.void;
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((failure) =>
        Schema.is(FleetError)(failure)
          ? failure
          : new FleetError({
              reason: `Ship notification timeout: ${notificationDiagnostic(failure)}`,
            })
      )
    )
);
