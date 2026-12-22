import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { isHostedDid } from "./alarm-config.ts";
import { HostedStatus } from "./alarm-hosted.ts";
import { readHostedStatus } from "./maintenance-lookup.ts";
import { notificationDids, notificationIdentity } from "./ship-notify.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

const unavailable = () =>
  new FleetError({ reason: "Hosted status unavailable" });

const statusRead = Effect.fn("Alarm.hostedStatus")(
  function* statusRead(
    runtime: StageConfigValue["runtime"],
    secret: string,
    did: string
  ) {
    const reader = yield* notificationIdentity(secret);

    if (reader.did !== runtime.RAT_KING_AGENT_STATUS_READER_DID) {
      return yield* unavailable();
    }

    const response = yield* readHostedStatus(
      runtime.RAT_KING_ENDPOINT,
      runtime.RAT_KING_SERVICE_DID,
      reader,
      did
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
    );

    if (response.kind !== "json" || response.status !== 200) {
      return yield* unavailable();
    }

    return yield* Schema.decodeUnknownEffect(HostedStatus)(response.body);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeout("5 seconds"),
      Effect.catchCause(() => Effect.succeed(null))
    )
);

export const hostedProbe = Effect.fn("Alarm.hostedProbe")(
  function* hostedProbe({ alarm, runtime }: StageConfigValue) {
    if (!alarm?.hostedTarget) {
      return { sample: Effect.succeed({}) };
    }

    const { name, owner } = alarm.hostedTarget;
    const did = runtime.RAT_KING_REMOTE_DID;
    const reader = runtime.RAT_KING_AGENT_STATUS_READER_DID;
    const secret = alarm.hostedReaderSecret;

    const entries = yield* notificationDids(alarm.notify.directory).pipe(
      Effect.mapError(
        () =>
          new FleetError({
            reason:
              "Cannot verify alarm.hostedTarget: check the alarm directory",
          })
      )
    );

    if (
      name !== runtime.RAT_KING_REMOTE_AGENT ||
      !isHostedDid(did) ||
      entries.get(name) !== did
    ) {
      return yield* new FleetError({
        reason:
          "alarm.hostedTarget.name must match RAT_KING_REMOTE_AGENT and resolve to RAT_KING_REMOTE_DID in the alarm directory",
      });
    }

    if (
      owner === name ||
      secret === undefined ||
      secret === alarm.notify.secret ||
      !isHostedDid(reader) ||
      reader === did ||
      runtime.RAT_KING_OPERATOR_DIDS.includes(reader) ||
      entries.get(runtime.RAT_KING_AGENT_NOTICE_DESK ?? "") === reader
    ) {
      return yield* new FleetError({
        reason:
          "Set a separate hosted owner, alarm.hostedReaderSecret and dedicated non-operator, non-desk RAT_KING_AGENT_STATUS_READER_DID",
      });
    }

    return {
      sample: statusRead(runtime, secret, did).pipe(
        Effect.map((status) => ({ hosted: { name, status } }))
      ),
    };
  }
);
