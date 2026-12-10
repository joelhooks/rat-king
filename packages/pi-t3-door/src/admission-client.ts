import { canonicalDecode } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import type { Transport } from "@rat-king/lexicon/transport";
import { Effect, Schema } from "effect";

import { CountersignRefusal } from "./countersign.ts";
import type { ReadAdmission } from "./countersign.ts";

export const encodeAdmittedEnvelope = Schema.encodeSync(
  Schema.fromJsonString(Defs.EncryptedEnvelope)
);

export const readAdmission = (transport: Transport["Service"]): ReadAdmission =>
  Effect.fn("T3Door.readAdmission")(
    function* read(ref: Parameters<ReadAdmission>[0]) {
      const params = yield* Schema.decodeEffect(Admission.Params)(ref);
      const request = yield* Admission.encodeParams(params);

      const response = yield* transport.request({
        input: undefined,
        method: Admission.Method.method,
        nsid: Admission.Method.nsid,
        params: Object.fromEntries(request),
      });

      if (response.kind !== "json" || response.status !== 200) {
        return yield* new CountersignRefusal({ reason: "admission" });
      }

      const output = yield* Schema.decodeUnknownEffect(Admission.Output)(
        response.body
      );

      const envelope = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.EncryptedEnvelope)
      )(yield* canonicalDecode(output.envelopeBytes));

      const { senderDid, recipientDid, messageId } = envelope.aad;
      const receivedAt = Date.parse(output.admittedAt);

      if (
        senderDid !== ref.senderDid ||
        recipientDid !== ref.recipientDid ||
        messageId !== ref.messageId ||
        !Number.isSafeInteger(receivedAt)
      ) {
        return yield* new CountersignRefusal({ reason: "admission" });
      }

      return { envelopeJson: encodeAdmittedEnvelope(envelope), receivedAt };
    },
    Effect.mapError(() => new CountersignRefusal({ reason: "admission" }))
  );
