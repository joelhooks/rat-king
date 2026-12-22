import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { isHostedDid } from "./alarm-config.ts";
import type { HostedFact } from "./alarm-hosted.ts";
import { HostedStatus } from "./alarm-hosted.ts";
import { readHostedStatus } from "./maintenance-lookup.ts";
import { notificationDids, notificationIdentity } from "./ship-notify.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

interface HostedSample {
  readonly hosted?: typeof HostedFact.Type;
}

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
      const empty: HostedSample = {};

      return empty;
    }

    const { name, owner } = alarm.hostedTarget;
    const did = runtime.RAT_KING_REMOTE_DID;
    const reader = runtime.RAT_KING_AGENT_STATUS_READER_DID;
    const secret = alarm.hostedReaderSecret;

    const unknown = (reason: string) => ({
      hosted: { name, reason, status: null },
    });

    const entries = yield* notificationDids(alarm.notify.directory).pipe(
      Effect.timeout("5 seconds"),
      Effect.catchCause(() => Effect.succeed(null))
    );

    if (entries === null) {
      return unknown(
        "Cannot verify alarm.hostedTarget: check the alarm directory"
      );
    }

    if (
      name !== runtime.RAT_KING_REMOTE_AGENT ||
      !isHostedDid(did) ||
      entries.get(name) !== did
    ) {
      return unknown(
        "alarm.hostedTarget.name must match RAT_KING_REMOTE_AGENT and resolve to RAT_KING_REMOTE_DID in the alarm directory"
      );
    }

    if (
      owner === name ||
      secret === undefined ||
      secret === alarm.notify.secret ||
      !isHostedDid(reader) ||
      reader === did ||
      runtime.RAT_KING_OPERATOR_DIDS.includes(reader) ||
      runtime.RAT_KING_OBSERVER_DIDS.includes(reader) ||
      entries.get(runtime.RAT_KING_AGENT_NOTICE_DESK ?? "") === reader
    ) {
      return unknown(
        "Set a separate hosted owner, alarm.hostedReaderSecret and dedicated non-operator, non-observer, non-desk RAT_KING_AGENT_STATUS_READER_DID"
      );
    }

    const status = yield* statusRead(runtime, secret, did);
    const hosted: typeof HostedFact.Type = { name, status };

    return { hosted };
  }
);
