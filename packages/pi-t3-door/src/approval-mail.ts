import { seal } from "@rat-king/envelope";
import { sealWitnessedAsk } from "@rat-king/envelope/ask-witness";
import { plaintextSuite, suite } from "@rat-king/envelope/canonical";
import type { Es256Signer } from "@rat-king/envelope/es256";
import * as Defs from "@rat-king/lexicon/defs";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Resolve from "@rat-king/lexicon/runtime.resolveLease";
import type { Transport } from "@rat-king/lexicon/transport";
import { tid } from "@rat-king/mailbox-client";
import { Document } from "@rat-king/mailbox-client/auth";
import { DateTime, Effect, Option, Schema } from "effect";

import { readAdmission } from "./admission-client.ts";
import type { ApprovalMail } from "./approval.ts";
import { encodeAsk } from "./consent-payload.ts";
import {
  CountersignRefusal,
  approvalMillis,
  askText,
  phoneAgreementKey,
} from "./countersign.ts";

export interface ApprovalMailboxConfig {
  readonly deskDid: string;
  readonly deskName: string;
  readonly signingKeyId: string;
  readonly signer: Es256Signer | CryptoKey;
  readonly phonePin: typeof Document.Type;
}

const decodeSendError = Schema.decodeUnknownOption(Send.ErrorBody);

const isLeaseMismatch = (error: Send.ErrorBodyValue) =>
  error.error === "LeaseMismatch";

const refuse = (reason: CountersignRefusal["reason"]) =>
  new CountersignRefusal({ reason });

export const approvalMail = (
  transport: Transport["Service"],
  config: ApprovalMailboxConfig
): ApprovalMail => {
  const peer = Effect.fn("T3Door.freshPeer")(
    function* peer(did: string) {
      const ref = yield* Schema.decodeEffect(Peer.Params)({ did });
      const params = yield* Peer.encodeParams(ref);

      const response = yield* transport.request({
        input: undefined,
        method: "GET",
        nsid: Peer.Method.nsid,
        params: Object.fromEntries(params),
      });

      if (response.kind !== "json" || response.status !== 200) {
        return yield* refuse("authority");
      }

      const record = yield* Schema.decodeUnknownEffect(Peer.Output)(
        response.body
      );

      const document = yield* Schema.decodeEffect(Document)(record.document);

      if (
        record.retired !== undefined ||
        record.directory === "degraded" ||
        document.id !== did
      ) {
        return yield* refuse("authority");
      }

      return document;
    },
    Effect.mapError(() => refuse("authority"))
  );

  const post = Effect.fn("T3Door.postApprovalEnvelope")(function* post(
    envelope: Send.InputValue["envelope"],
    fence: Pick<Send.InputValue, "leaseId" | "generation">
  ) {
    const input = yield* Schema.encodeEffect(Send.Input)({
      ...fence,
      envelope,
      wakeReason: "to",
      woke: true,
    });

    return yield* transport.request({
      input,
      method: "POST",
      nsid: Send.Method.nsid,
      params: undefined,
    });
  });

  const ownFence = Effect.fn("T3Door.resolveApprovalSenderFence")(
    function* ownFence(did: Resolve.ParamsValue["did"]) {
      const params = yield* Resolve.encodeParams({ did });

      const response = yield* transport.request({
        input: undefined,
        method: "GET",
        nsid: Resolve.Method.nsid,
        params: Object.fromEntries(params),
      });

      if (response.kind !== "json" || response.status !== 200) {
        return yield* refuse("admission");
      }

      const { lease } = yield* Schema.decodeUnknownEffect(Resolve.Output)(
        response.body
      );

      if (lease.did !== did) {
        return yield* refuse("admission");
      }

      return { generation: lease.generation, leaseId: lease.leaseId };
    }
  );

  return {
    authority: Effect.gen(function* authority() {
      return {
        desk: yield* peer(config.deskDid),
        phone: yield* peer(config.phonePin.id),
        phoneDid: yield* Schema.decodeEffect(Defs.Aad.schema.fields.senderDid)(
          config.phonePin.id
        ).pipe(Effect.mapError(() => refuse("authority"))),
        phonePin: config.phonePin,
      };
    }),
    prepare: Effect.fn("T3Door.prepareApprovalMail")(
      function* prepare(challenge, sensitivity, authority) {
        const encrypt = sensitivity === "customer-data";
        const recipientKeyId = `${authority.phoneDid}#encryption`;

        const [clock = 0, micros = 0] = crypto.getRandomValues(
          new Uint16Array(2)
        );

        const payload = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.SigningPayload)
        )({
          aad: {
            expiresAt: DateTime.formatIso(
              DateTime.makeUnsafe(challenge.issuedAt + approvalMillis)
            ),
            messageId: tid(challenge.issuedAt, clock, micros),
            recipientDid: authority.phoneDid,
            recipientKeyId,
            senderDid: authority.desk.id,
          },
          body: new TextEncoder().encode(
            encodeAsk({
              body: askText(challenge),
              from: config.deskName,
              kind: "ask",
              summary: challenge.action,
            })
          ),
          suite: encrypt ? suite : plaintextSuite,
          version: 1,
        });

        const request = {
          payload,
          recipientKeyId,
          signingKey: config.signer,
          signingKeyId: config.signingKeyId,
        };

        if (!encrypt) {
          return { challenge, envelope: yield* seal(request) };
        }

        const key = yield* phoneAgreementKey(authority, recipientKeyId);

        const witnessed = yield* sealWitnessedAsk({
          ...request,
          recipientKey: key,
        });

        return { challenge, ...witnessed };
      },
      Effect.mapError(() => refuse("ask"))
    ),
    read: readAdmission(transport),
    send: Effect.fn("T3Door.sendApprovalMail")(
      function* send(envelope) {
        const { senderDid } = envelope.aad;

        if (senderDid !== config.deskDid) {
          return yield* refuse("admission");
        }

        const initial = yield* post(envelope, {});

        const response =
          initial.status === 409 &&
          initial.kind === "json" &&
          Option.exists(decodeSendError(initial.body), isLeaseMismatch)
            ? yield* post(envelope, yield* ownFence(senderDid))
            : initial;

        if (response.kind !== "json" || response.status !== 200) {
          return yield* refuse("admission");
        }

        const { receipt } = yield* Schema.decodeUnknownEffect(Send.Output)(
          response.body
        );

        if (
          receipt.state !== "accepted" ||
          receipt.recipientDid !== envelope.aad.recipientDid ||
          receipt.message.senderDid !== envelope.aad.senderDid ||
          receipt.message.messageId !== envelope.aad.messageId
        ) {
          return yield* refuse("admission");
        }

        return yield* Effect.void;
      },
      Effect.mapError(() => refuse("admission"))
    ),
  };
};
