import { canonical } from "@rat-king/envelope/canonical";
import type * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import { Effect } from "effect";

import { base64url, unbase64url } from "./auth.ts";
import { failure } from "./failure.ts";
import { MailboxStore } from "./store.ts";
import { trafficDid } from "./traffic-store.ts";

export const mayReadAdmission = (
  ref: Admission.ParamsValue,
  issuer: string
): boolean =>
  ref.recipientDid !== trafficDid &&
  (issuer === ref.senderDid || issuer === ref.recipientDid);

export const getAdmission = Effect.fn("Mailbox.getAdmission")(
  function* getAdmission(ref: Admission.ParamsValue, issuer: string) {
    if (!mayReadAdmission(ref, issuer)) {
      return yield* failure("Forbidden", 403);
    }

    const { senderDid, recipientDid, messageId } = ref;
    const store = yield* MailboxStore;

    return yield* store.readTransaction((tx): Admission.OutputValue => {
      if (tx.recipient() !== recipientDid) {
        throw failure("Forbidden", 403);
      }

      const row = tx.get(senderDid, messageId);

      if (row === undefined || row.admission.originalId !== undefined) {
        throw failure("AdmissionNotFound", 404);
      }

      const { admission, canonicalBytes, envelope } = row;
      const { recordedAt, message } = admission;
      const { aad } = envelope;

      if (
        recordedAt === undefined ||
        admission.state !== "accepted" ||
        admission.recipientDid !== recipientDid ||
        message.senderDid !== senderDid ||
        message.messageId !== messageId ||
        aad.senderDid !== senderDid ||
        aad.recipientDid !== recipientDid ||
        aad.messageId !== messageId ||
        canonicalBytes !== base64url(canonical(envelope))
      ) {
        throw failure("MailboxUnavailable", 503);
      }

      return {
        admittedAt: recordedAt,
        envelopeBytes: unbase64url(canonicalBytes),
      };
    });
  }
);
