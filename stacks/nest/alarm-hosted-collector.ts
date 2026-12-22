import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import type { AlarmSettingsValue, AlarmReadingValue } from "./alarm-config.ts";
import { isHostedDid } from "./alarm-config.ts";
import type { HostedFact } from "./alarm-hosted.ts";
import { HostedStatus, hostedKey } from "./alarm-hosted.ts";
import { isJournalReadProblem } from "./alarm-journal.ts";
import { readHostedStatus } from "./maintenance-lookup.ts";
import { notificationDids, notificationIdentity } from "./ship-notify.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

type HostedReadings = Partial<
  Record<`hosted.unsettled/${string}`, AlarmReadingValue>
>;

export const requireHostedReading = Effect.fn("Alarm.requireHostedReading")(
  function* requireHostedReading<A extends HostedReadings, E, R>(
    settings: AlarmSettingsValue | undefined,
    name: string,
    read: Effect.Effect<A, E, R>
  ) {
    const key = hostedKey(name);

    const retry = (reason: string) =>
      new FleetError({
        reason: `${key}: ${reason}. Before activation, rerun alarm-check --require-hosted ${name}`,
      });

    if (settings?.enabled !== true || settings.hostedTarget?.name !== name) {
      return yield* retry(
        "No matching enabled alarm.hostedTarget: check the configured name and alarm.enabled"
      );
    }

    const readings = yield* read.pipe(
      Effect.mapError((error) =>
        retry(
          Schema.is(FleetError)(error) && isJournalReadProblem(error.reason)
            ? error.reason
            : "Alarm measurements unavailable: check the alarm worker logs"
        )
      )
    );

    const reading = readings[key];

    if (reading?.status !== "ok" && reading?.status !== "firing") {
      const detail =
        reading?.status === "unknown"
          ? (reading.evidence ?? "unknown")
          : (reading?.status ?? "missing");

      return yield* retry(`Fresh status required, got ${detail}`);
    }

    return readings;
  }
);

interface HostedSample {
  readonly hosted?: typeof HostedFact.Type;
}

const unavailable = (cause: string) =>
  new FleetError({ reason: `Hosted status unavailable: ${cause}` });

const badReply = () =>
  unavailable("bad reply from agent.status; check the Worker response format");

const requestFailed = () =>
  unavailable("request failed; check network connectivity to the mailbox");

const statusRead = Effect.fn("Alarm.hostedStatus")(
  function* statusRead(
    runtime: StageConfigValue["runtime"],
    secret: string,
    did: string
  ) {
    const reader = yield* notificationIdentity(secret).pipe(
      Effect.mapError(() =>
        unavailable("cannot load the status reader identity")
      )
    );

    if (reader.did !== runtime.RAT_KING_AGENT_STATUS_READER_DID) {
      return yield* unavailable(
        "alarm.hostedReaderSecret does not match RAT_KING_AGENT_STATUS_READER_DID"
      );
    }

    const response = yield* readHostedStatus(
      runtime.RAT_KING_ENDPOINT,
      runtime.RAT_KING_SERVICE_DID,
      reader,
      did
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError(requestFailed)
    );

    if (response.status !== 200) {
      return yield* unavailable(
        response.status === 403
          ? "HTTP 403; check the status reader grant"
          : `HTTP ${response.status}`
      );
    }

    if (response.kind !== "json") {
      return yield* badReply();
    }

    return yield* Schema.decodeUnknownEffect(HostedStatus)(response.body).pipe(
      Effect.mapError(badReply)
    );
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () =>
          Effect.fail(
            unavailable(
              "timeout after 5 seconds; check mailbox and reader availability"
            )
          ),
      }),
      Effect.catchDefect(() => Effect.fail(requestFailed())),
      Effect.match({
        onFailure: ({ reason }) => ({ reason, status: null }),
        onSuccess: (status) => ({ status }),
      })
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

    const result = yield* statusRead(runtime, secret, did);
    const hosted: typeof HostedFact.Type = { name, ...result };

    return { hosted };
  }
);
