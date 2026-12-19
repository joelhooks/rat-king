import { connect } from "node:http2";

import { Clock, Effect, Option, Schema } from "effect";

import { cryptoOperation } from "../../packages/envelope/src/webcrypto.ts";
import type * as Push from "../../packages/lexicon/src/device.pendingPush.ts";
import {
  base64url,
  unbase64url,
} from "../../packages/mailbox-client/src/auth.ts";

const Credential = Schema.fromJsonString(
  Schema.Struct({
    bundleId: Schema.NonEmptyString.check(
      Schema.isPattern(/^[a-zA-Z0-9.-]+$/u)
    ),
    keyId: Schema.NonEmptyString.check(Schema.isPattern(/^[A-Z0-9]{10}$/u)),
    privateKey: Schema.NonEmptyString,
    teamId: Schema.NonEmptyString.check(Schema.isPattern(/^[A-Z0-9]{10}$/u)),
  })
);

export interface PushCause {
  readonly apnsId?: string | undefined;
  readonly environment: Push.NoticeValue["environment"];
  readonly reason?: string | undefined;
  readonly status?: number | undefined;
  readonly transport?: string | undefined;
}

export type PushOutcome =
  | { readonly apnsId?: string; readonly sent: true }
  | { readonly cause: PushCause; readonly sent: false };

export type SendPush = (notice: Push.NoticeValue) => Effect.Effect<PushOutcome>;

export type ApnsOrigins = Readonly<
  Record<Push.NoticeValue["environment"], string>
>;

const appleOrigins: ApnsOrigins = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

const part = (value: string) => base64url(new TextEncoder().encode(value));

const ApnsId = Schema.String.check(
  Schema.isPattern(/^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/u)
);

export const APNS_REASONS = [
  "BadCertificate",
  "BadCertificateEnvironment",
  "BadCollapseId",
  "BadDeviceToken",
  "BadEnvironmentKeyIdInToken",
  "BadEnvironmentKeyInToken",
  "BadExpirationDate",
  "BadMessageId",
  "BadPath",
  "BadPriority",
  "BadTopic",
  "DeviceTokenNotForTopic",
  "DuplicateHeaders",
  "ExpiredProviderToken",
  "ExpiredToken",
  "Forbidden",
  "IdleTimeout",
  "InternalServerError",
  "InvalidProviderToken",
  "InvalidPushType",
  "MethodNotAllowed",
  "MissingDeviceToken",
  "MissingProviderToken",
  "MissingTopic",
  "PayloadEmpty",
  "PayloadTooLarge",
  "ServiceUnavailable",
  "Shutdown",
  "TooManyProviderTokenUpdates",
  "TooManyRequests",
  "TopicDisallowed",
  "Unregistered",
  "UnrelatedKeyIdInToken",
] as const;

const Reason = Schema.Literals(APNS_REASONS);

const ReasonBody = Schema.fromJsonString(
  Schema.Struct({ reason: Schema.String })
);

const Coded = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{1,64}$/u)),
});

const Caused = Schema.Struct({ cause: Coded });

const reasonOf = (body: string) =>
  Option.getOrUndefined(
    Option.map(Schema.decodeOption(ReasonBody)(body), ({ reason }) =>
      Schema.is(Reason)(reason) ? reason : "Unrecognized"
    )
  );

const transportOf = (error: Error) =>
  Option.getOrElse(
    Option.orElse(
      Option.map(
        Schema.decodeUnknownOption(Caused)(error),
        ({ cause }) => cause.code
      ),
      () =>
        Option.map(Schema.decodeUnknownOption(Coded)(error), ({ code }) => code)
    ),
    () => "error"
  );

const failed = (cause: PushCause): PushOutcome => ({ cause, sent: false });

const request = (
  notice: Push.NoticeValue,
  token: string,
  topic: string,
  origins: ApnsOrigins
) =>
  Effect.callback<PushOutcome>((resume) => {
    const { environment } = notice;
    const client = connect(origins[environment]);
    let done = false;
    let status: number | undefined;
    let apnsId: string | undefined;
    let body = "";

    const finish = (outcome: PushOutcome) => {
      if (done) {
        return;
      }

      done = true;
      client.destroy();
      resume(Effect.succeed(outcome));
    };

    const broken = (error: Error) => {
      const transport = transportOf(error);

      finish(
        failed(
          status === undefined
            ? { environment, transport }
            : { apnsId, environment, reason: reasonOf(body), status, transport }
        )
      );
    };

    client.once("error", broken);

    const stream = client.request({
      ":method": "POST",
      ":path": `/3/device/${notice.token}`,
      "apns-expiration": "0",
      "apns-priority": "10",
      "apns-push-type": "alert",
      "apns-topic": topic,
      authorization: `bearer ${token}`,
      "content-type": "application/json",
    });

    stream.setEncoding("utf-8");
    stream.once("error", broken);
    stream.once("response", (headers) => {
      status = Number(headers[":status"]);
      apnsId = Option.getOrUndefined(
        Schema.decodeUnknownOption(ApnsId)(headers["apns-id"])
      );

      if (status === 200) {
        finish(apnsId === undefined ? { sent: true } : { apnsId, sent: true });
      }
    });
    stream.on("data", (chunk: string) => {
      if (body.length < 4096) {
        body += chunk;
      }
    });

    const settle = () => {
      if (status === undefined) {
        finish(failed({ environment, transport: "closed" }));
      } else {
        finish(failed({ apnsId, environment, reason: reasonOf(body), status }));
      }
    };

    stream.once("end", settle);
    stream.once("close", settle);
    stream.end(
      JSON.stringify({
        admissionSeq: notice.admissionSeq,
        aps: { alert: { body: notice.body, title: notice.title } },
        messageId: notice.messageId,
      })
    );

    return Effect.sync(() => {
      done = true;
      client.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.succeed(
          failed({ environment: notice.environment, transport: "timeout" })
        ),
    })
  );

const importKey = (pem: string) =>
  Effect.try(() =>
    unbase64url(
      pem
        .replaceAll(/-{5}(?:BEGIN|END) PRIVATE KEY-{5}/gu, "")
        .replaceAll(/\s/gu, "")
    )
  ).pipe(
    Effect.flatMap((bytes) =>
      cryptoOperation(
        crypto.subtle.importKey.bind(
          crypto.subtle,
          "pkcs8",
          bytes,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"]
        )
      )
    ),
    Effect.option
  );

export const apnsSender = Effect.fn("Alarm.apnsSender")(function* apnsSender(
  raw: string,
  origins: ApnsOrigins = appleOrigins
) {
  const config = Option.getOrUndefined(Schema.decodeOption(Credential)(raw));

  if (config === undefined) {
    return null;
  }

  const key = yield* importKey(config.privateKey);

  if (Option.isNone(key)) {
    return null;
  }

  const header = part(JSON.stringify({ alg: "ES256", kid: config.keyId }));
  let cached: { at: number; token: string } | undefined;

  const send: SendPush = Effect.fn("Alarm.sendApns")(
    function* sendApns(notice: Push.NoticeValue) {
      const now = yield* Clock.currentTimeMillis;

      if (
        cached === undefined ||
        now < cached.at ||
        now - cached.at >= 45 * 60_000
      ) {
        const claims = part(
          JSON.stringify({ iat: Math.floor(now / 1000), iss: config.teamId })
        );

        const unsigned = `${header}.${claims}`;

        const signature = yield* cryptoOperation(
          crypto.subtle.sign.bind(
            crypto.subtle,
            { hash: "SHA-256", name: "ECDSA" },
            key.value,
            new TextEncoder().encode(unsigned)
          )
        );

        cached = {
          at: now,
          token: `${unsigned}.${base64url(new Uint8Array(signature))}`,
        };
      }

      return yield* request(notice, cached.token, config.bundleId, origins);
    },
    (effect, notice) =>
      effect.pipe(
        Effect.catchCause(() =>
          Effect.succeed(
            failed({ environment: notice.environment, transport: "signing" })
          )
        )
      )
  );

  return send;
});
