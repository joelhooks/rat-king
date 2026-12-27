import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";

import * as Wake from "../../packages/lexicon/src/desk.wake.ts";
import type { SendOutcome } from "../../packages/mailbox-client/src/index.ts";
import { SendOutcomes } from "../../packages/mailbox-client/src/index.ts";
import { readDirectoryEntries } from "../../packages/ratking-client/src/directory.ts";
import type { Resolved } from "../../packages/ratking-client/src/directory.ts";
import { encodePayload } from "../../packages/ratking-client/src/payload.ts";
import type { AlarmKeyValue } from "./alarm-config.ts";
import type { PendingWake } from "./alarm-desk-wake.ts";
import type { NameLookup } from "./alarm-name-lookup.ts";
import { terminalRefusal } from "./alarm-refusal.ts";
import type { Delivery } from "./alarm.ts";
import { MaintenancePreparationRefused } from "./maintenance-inbox.ts";
import { maintenanceRecipient } from "./maintenance-lookup.ts";
import { ShipSettings } from "./ship-config.ts";
import { prepareShipNotification } from "./ship-notify.ts";
import type { CompleteNotificationTargets } from "./ship-notify.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export const withAlarmMailTransport = <A, E, R>(
  operation: Effect.Effect<A, E, R | HttpClient.HttpClient>
) =>
  operation.pipe(
    Effect.provide(NodeHttpClient.layerUndiciOptions()),
    Effect.scoped
  );

const completeMaintenanceTargets =
  (
    config: StageConfigValue,
    sender: string,
    recipient: string
  ): CompleteNotificationTargets =>
  (identity, targets, missingFromSnapshot) =>
    Effect.gen(function* complete() {
      if (targets.find(({ name }) => name === sender)?.did !== identity.did) {
        return yield* new FleetError({
          reason: "Alarm signer could not be verified",
        });
      }

      if (
        targets.some(({ name }) => name === recipient) ||
        !(yield* missingFromSnapshot(recipient))
      ) {
        return targets;
      }

      const target = yield* maintenanceRecipient(
        config.runtime.RAT_KING_ENDPOINT,
        config.runtime.RAT_KING_SERVICE_DID,
        identity,
        recipient
      );

      return target === null ? targets : [...targets, target];
    });

export const DESK_LOOKUP_LIMIT = 64;

const DESK_LOOKUP_TIMEOUT = "3 seconds";

const DESK_LOOKUP_BATCH_TIMEOUT = "8 seconds";

export const lookupWindow = (
  names: readonly string[],
  cycle: number,
  limit = DESK_LOOKUP_LIMIT
) => {
  const ordered = names.toSorted();

  if (ordered.length <= limit) {
    return ordered;
  }

  const start = (cycle * limit) % ordered.length;

  return [...ordered.slice(start), ...ordered.slice(0, start)].slice(0, limit);
};

export interface DeskLookup {
  readonly cycle: number;
  readonly unanswered: Set<string>;
}

const completeDeskTargets =
  (
    config: StageConfigValue,
    names: readonly string[],
    { cycle, unanswered }: DeskLookup
  ): CompleteNotificationTargets =>
  (identity, targets) =>
    Effect.gen(function* complete() {
      const known = new Set(targets.map(({ name }) => name));
      const found: Resolved[] = [];

      const wanted = lookupWindow(
        names.filter((name) => !known.has(name)),
        cycle
      );

      for (const name of wanted) {
        unanswered.add(name);
      }

      yield* Effect.forEach(
        wanted,
        (name) =>
          maintenanceRecipient(
            config.runtime.RAT_KING_ENDPOINT,
            config.runtime.RAT_KING_SERVICE_DID,
            identity,
            name
          ).pipe(
            Effect.timeout(DESK_LOOKUP_TIMEOUT),
            Effect.tap((target) =>
              Effect.sync(() => {
                unanswered.delete(name);

                if (target !== null) {
                  found.push(target);
                }
              })
            ),
            Effect.ignore
          ),
        { concurrency: 8, discard: true }
      ).pipe(Effect.timeoutOption(DESK_LOOKUP_BATCH_TIMEOUT));

      return [...targets, ...found];
    });

export interface ReaderLookup {
  readonly lookup: NameLookup;
  readonly names: readonly string[];
}

const completeReaderTargets =
  (
    config: StageConfigValue,
    { lookup, names }: ReaderLookup
  ): CompleteNotificationTargets =>
  (identity, targets) => {
    const known = new Set(targets.map(({ name }) => name));

    return lookup
      .resolve(
        names.filter((name) => !known.has(name)),
        (name) =>
          maintenanceRecipient(
            config.runtime.RAT_KING_ENDPOINT,
            config.runtime.RAT_KING_SERVICE_DID,
            identity,
            name
          ).pipe(Effect.timeout(DESK_LOOKUP_TIMEOUT))
      )
      .pipe(Effect.map((found) => [...targets, ...found]));
  };

export const prepareAlarmMail = Effect.fn("Alarm.prepareMail")(
  function* prepareAlarmMail(
    config: StageConfigValue,
    names: readonly string[],
    text: string,
    skipUnknown?: boolean,
    purpose?: "maintenance" | "desk-wake",
    lookup?: DeskLookup,
    readers?: ReaderLookup
  ) {
    if (config.alarm === undefined || config.ship === undefined) {
      return yield* new FleetError({
        reason: "Alarm notification configuration required",
      });
    }

    const { sender = "operator", ...notify } = config.alarm.notify;

    const ship = yield* Schema.decodeEffect(ShipSettings)({
      ...config.ship,
      notify: {
        ...notify,
        from: sender,
        to: [sender, ...new Set(names)],
      },
    }).pipe(
      Effect.mapError(
        () =>
          new FleetError({ reason: "Invalid alarm notification configuration" })
      )
    );

    const desk = config.alarm.musterDesk;

    let complete: CompleteNotificationTargets | undefined;

    if (purpose === "desk-wake") {
      complete = completeDeskTargets(
        config,
        names,
        lookup ?? { cycle: 0, unanswered: new Set() }
      );
    } else if (
      purpose === "maintenance" &&
      config.alarm.maintenanceLookup === true &&
      names.length === 1 &&
      names[0] === desk
    ) {
      complete = completeMaintenanceTargets(config, sender, desk);
    } else if (readers !== undefined) {
      complete = completeReaderTargets(config, readers);
    }

    const prepared = yield* prepareShipNotification(
      { ...config, ship },
      text,
      skipUnknown === true || complete !== undefined,
      complete
    );

    if (
      prepared.targets.find((target) => target.name === sender)?.did !==
      prepared.senderDid
    ) {
      return yield* new FleetError({
        reason: `Alarm signer is not the configured ${sender}`,
      });
    }

    return { ...prepared, sender };
  }
);

export const checkAlarmDirectory = Effect.fn("Alarm.checkDirectory")(
  function* checkAlarmDirectory(directory: string) {
    const entries = yield* readDirectoryEntries(directory).pipe(
      Effect.orElseSucceed(() => ({}))
    );

    if (Object.keys(entries).length === 0) {
      return yield* new FleetError({ reason: "Alarm directory unavailable" });
    }

    return yield* Effect.void;
  }
);

export const prepareAlarmDeliveries = Effect.fn("Alarm.prepareDeliveries")(
  function* prepareAlarmDeliveries(
    config: StageConfigValue,
    key: AlarmKeyValue,
    names: readonly string[],
    text: string,
    over: boolean
  ) {
    const prepared = yield* prepareAlarmMail(config, names, text, true);

    const resolved = names.filter((name) =>
      prepared.targets.some((item) => item.name === name)
    );

    if (resolved.length === 0) {
      const directory = config.alarm?.notify.directory;

      if (!over || directory === undefined) {
        return yield* new FleetError({
          reason: "Alarm recipient could not be resolved",
        });
      }

      yield* checkAlarmDirectory(directory);
    }

    const dropped = names.length - resolved.length;

    const body =
      dropped === 0
        ? prepared.body
        : yield* encodePayload({
            body: `${text} Evidence: ${dropped} retired or unknown recipient(s) dropped.`,
            from: prepared.sender,
            kind: "message",
          }).pipe(
            Effect.mapError(
              () =>
                new FleetError({
                  reason: "Alarm notification payload invalid",
                })
            )
          );

    const deliveries: (typeof Delivery.Type)[] = [];

    for (const name of resolved) {
      const target = prepared.targets.find((item) => item.name === name);

      if (target === undefined) {
        continue;
      }

      deliveries.push({
        envelope: yield* prepared.client.seal(target.did, body, {
          encrypt: false,
        }),
        key,
        recipient: name,
        text,
      });
    }

    return deliveries;
  },
  Effect.scoped
);

export const prepareMaintenanceNotice = Effect.fn(
  "Alarm.prepareMaintenanceNotice"
)(function* prepareMaintenanceNotice(
  config: StageConfigValue,
  recipient: string,
  text: string
) {
  const prepared = yield* prepareAlarmMail(
    config,
    [recipient],
    text,
    true,
    "maintenance"
  );

  const target = prepared.targets.find(({ name }) => name === recipient);

  if (target === undefined) {
    return yield* new MaintenancePreparationRefused();
  }

  return {
    envelope: yield* prepared.client
      .seal(target.did, prepared.body, {
        encrypt: false,
      })
      .pipe(Effect.mapError(() => new MaintenancePreparationRefused())),
    recipient,
  };
}, Effect.scoped);

export const submitAlarmDelivery = <R>(
  prepare: Effect.Effect<Effect.Effect<SendOutcome>, FleetError, R>
) =>
  Effect.gen(function* submit() {
    const send = yield* prepare.pipe(
      Effect.timeoutOrElse({
        duration: "8 seconds",
        orElse: () =>
          Effect.fail(
            new FleetError({ reason: "Alarm delivery preparation timed out" })
          ),
      })
    );

    const result = yield* send.pipe(
      Effect.timeoutOrElse({
        duration: "8 seconds",
        orElse: () =>
          Effect.fail(
            new FleetError({ reason: "Alarm notifications unavailable" })
          ),
      })
    );

    if (SendOutcomes.$is("Rejected")(result)) {
      const refusal = terminalRefusal(result.error);

      if (refusal !== undefined) {
        return yield* refusal;
      }
    }

    if (
      SendOutcomes.$is("Uncertain")(result) ||
      (SendOutcomes.$is("Rejected")(result) &&
        (result.error.error === "MailboxUnavailable" ||
          (result.error.status !== undefined &&
            result.error.status >= 500 &&
            result.error.status < 600)))
    ) {
      return yield* new FleetError({
        reason: "Alarm notifications unavailable",
      });
    }

    if (!SendOutcomes.$is("Accepted")(result)) {
      return yield* new FleetError({
        reason: "Alarm message delivery not accepted",
      });
    }

    return yield* Effect.void;
  });

export const sendAlarmDelivery = Effect.fn("Alarm.sendDelivery")(
  function* sendAlarmDelivery(
    config: StageConfigValue,
    delivery: Pick<typeof Delivery.Type, "envelope" | "recipient">,
    purpose?: "maintenance"
  ) {
    return yield* submitAlarmDelivery(
      prepareAlarmMail(
        config,
        [delivery.recipient],
        "",
        undefined,
        purpose
      ).pipe(Effect.map(({ client }) => client.send(delivery.envelope)))
    );
  },
  Effect.scoped
);

const prepareDeskWake = Effect.fn("Alarm.prepareDeskWake")(
  function* prepareDeskWake(
    config: StageConfigValue,
    recipient: string,
    record: typeof Wake.Main.Encoded
  ) {
    const prepared = yield* prepareAlarmMail(config, [recipient], "");
    const target = prepared.targets.find((item) => item.name === recipient);

    if (target === undefined) {
      return yield* new FleetError({
        reason: "Desk waker could not be resolved",
      });
    }

    const typed = yield* Schema.decodeEffect(Wake.Main)(record);

    const body = yield* encodePayload({
      body: yield* Schema.encodeEffect(Schema.fromJsonString(Wake.Main))(typed),
      from: prepared.sender,
      kind: "data",
      summary: `wake ${record.name} for ${record.messageId}`,
      to: recipient,
    });

    const envelope = yield* prepared.client.seal(target.did, body, {
      encrypt: false,
    });

    return { envelope, recipient };
  },
  Effect.scoped
);

const sendDeskWake = Effect.fn("Alarm.sendDeskWake")(function* sendDeskWake(
  config: StageConfigValue,
  delivery: PendingWake
) {
  const prepared = yield* prepareAlarmMail(config, [delivery.recipient], "");

  const result = yield* prepared.client.send(delivery.envelope, {
    wakeReason: "data",
    woke: false,
  });

  if (!SendOutcomes.$is("Accepted")(result)) {
    return yield* new FleetError({ reason: "Desk wake delivery not accepted" });
  }

  return yield* Effect.void;
}, Effect.scoped);

const withDeskWakeDeadline = <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  phase: "prepare" | "send"
) =>
  operation.pipe(
    Effect.mapError(
      () => new FleetError({ reason: `Desk wake ${phase} unavailable` })
    ),
    Effect.timeoutOrElse({
      duration: "8 seconds",
      orElse: () =>
        Effect.fail(new FleetError({ reason: `Desk wake ${phase} timed out` })),
    })
  );

const sendCanaryProbe = Effect.fn("Alarm.sendCanaryProbe")(
  function* sendCanaryProbe(
    config: StageConfigValue,
    recipient: string,
    text: string
  ) {
    const prepared = yield* prepareAlarmMail(
      config,
      [recipient],
      text,
      true,
      "desk-wake"
    );

    const target = prepared.targets.find((item) => item.name === recipient);

    if (target === undefined) {
      return yield* new FleetError({
        reason: "Wake canary could not be resolved",
      });
    }

    const envelope = yield* prepared.client.seal(target.did, prepared.body, {
      encrypt: false,
    });

    const result = yield* prepared.client.send(envelope);

    if (!SendOutcomes.$is("Accepted")(result)) {
      return yield* new FleetError({
        reason: "Wake canary probe not accepted",
      });
    }

    return envelope.aad.messageId;
  },
  Effect.scoped
);

export const deskWakeMail = (config: StageConfigValue) => ({
  prepare: (recipient: string, record: typeof Wake.Main.Encoded) =>
    withDeskWakeDeadline(prepareDeskWake(config, recipient, record), "prepare"),
  probe: (recipient: string, text: string) =>
    sendCanaryProbe(config, recipient, text).pipe(
      Effect.mapError(
        () => new FleetError({ reason: "Wake canary probe unavailable" })
      ),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            new FleetError({ reason: "Wake canary probe timed out" })
          ),
      })
    ),
  send: (delivery: PendingWake) =>
    withDeskWakeDeadline(sendDeskWake(config, delivery), "send"),
});

export { AlarmRefused, terminalRefusal } from "./alarm-refusal.ts";
