import { it } from "@effect/vitest";
import { canonical } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { getAdmission } from "../src/admission-read.ts";
import { base64url } from "../src/auth.ts";
import { runInbox } from "../src/inbox-http.ts";
import { MailboxStore } from "../src/store.ts";
import { tid } from "../src/tid.ts";
import { testStore } from "./helpers.ts";

const other = "did:web:other.example.invalid";

const corruptFields = [
  ["$.admission.state", "acked"],
  ["$.admission.recipientDid", other],
  ["$.admission.message.senderDid", other],
  ["$.admission.message.messageId", "3aaaaaaaaaaac"],
  ["$.canonicalBytes", "AA"],
] as const;

const corruptAad = [
  ["senderDid", other],
  ["recipientDid", other],
  ["messageId", "3aaaaaaaaaaac"],
] as const;

it.effect.prop(
  "every mismatched field in a stored admission refuses readback independently",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([offset]) =>
    Effect.gen(function* checkAdmissionIntegrity() {
      const storage = yield* testStore;
      const { envelope } = yield* sealed();

      const {
        messageId,
        recipientDid: recipient,
        senderDid: sender,
      } = envelope.aad;

      const ref = yield* Schema.decodeEffect(Admission.Params)({
        messageId,
        recipientDid: recipient,
        senderDid: sender,
      });

      const admission = yield* Schema.decodeEffect(Defs.Receipt)({
        message: { messageId, senderDid: sender },
        recipientDid: recipient,
        recordedAt: DateTime.formatIso(
          DateTime.makeUnsafe(1_800_000_000_000 + offset)
        ),
        seq: 1,
        state: "accepted",
      });

      const original = JSON.stringify({
        admission,
        canonicalBytes: base64url(canonical(envelope)),
        current: admission,
        envelope: yield* Schema.encodeEffect(Defs.EncryptedEnvelope)(envelope),
      });

      yield* Effect.sync(() =>
        storage.sql.exec(
          "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
          sender,
          messageId,
          original
        )
      );

      const read = getAdmission(ref, recipient).pipe(
        Effect.provide(storage.layer)
      );

      expect((yield* read).admittedAt).toBe(admission.recordedAt);

      for (const [path, value] of corruptFields) {
        yield* Effect.sync(() =>
          storage.sql.exec(
            "UPDATE messages SET value=json_set(?, ?, ?) WHERE sender=? AND tid=?",
            original,
            path,
            value,
            sender,
            messageId
          )
        );

        expect(yield* Effect.flip(read), path).toMatchObject({
          error: "MailboxUnavailable",
          status: 503,
        });
      }

      for (const [field, value] of corruptAad) {
        const changed = {
          ...envelope,
          aad: { ...envelope.aad, [field]: value },
        };

        const encoded = base64url(canonical(changed));

        yield* Effect.sync(() =>
          storage.sql.exec(
            "UPDATE messages SET value=json_set(?, ?, ?, '$.canonicalBytes', ?) WHERE sender=? AND tid=?",
            original,
            `$.envelope.aad.${field}`,
            value,
            encoded,
            sender,
            messageId
          )
        );
        expect(yield* Effect.flip(read), field).toMatchObject({
          error: "MailboxUnavailable",
          status: 503,
        });
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "the recipient cell checks ownership and looks up the full tuple, not a DID or TID alone",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([offset]) =>
    Effect.gen(function* scopedAdmission() {
      const storage = yield* testStore;
      const { envelope } = yield* sealed();
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));

      const save = Effect.fn("Test.saveAdmission")(function* save(
        sender: string,
        at: number,
        kind: "original" | "copy" | "no-time"
      ) {
        const messageId = tid(1_800_000_000_000 + offset, 0);

        const ref = yield* Schema.decodeEffect(Admission.Params)({
          messageId,
          recipientDid,
          senderDid: sender,
        });

        const box = { ...envelope, aad: { ...envelope.aad, ...ref } };
        const recordedAt = DateTime.formatIso(DateTime.makeUnsafe(at));

        const receipt = {
          message: { messageId, senderDid: sender },
          recipientDid,
          seq: at,
          state: "accepted",
        };

        if (kind !== "no-time") {
          Object.assign(receipt, { recordedAt });
        }

        if (kind === "copy") {
          Object.assign(receipt, { originalId: envelope.aad.messageId });
        }

        const admission = yield* Schema.decodeEffect(Defs.Receipt)(receipt);

        const bytes = canonical(box);

        yield* service.transaction((tx) => {
          tx.put({
            admission,
            canonicalBytes: base64url(bytes),
            current: admission,
            envelope: box,
          });
        });

        return { bytes, recordedAt, ref };
      });

      const a = yield* save(senderDid, 1, "original");
      const b = yield* save(other, 2, "original");

      const read = (ref: Admission.ParamsValue, issuer: string) =>
        runInbox(Admission.Method.nsid, JSON.stringify(ref), issuer, [
          other,
        ]).pipe(Effect.provide(storage.layer));

      for (const { bytes, recordedAt, ref } of [a, b]) {
        const output = yield* read(ref, recipientDid).pipe(
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(Admission.Output))
          )
        );

        expect(output).toEqual({
          admittedAt: recordedAt,
          envelopeBytes: bytes,
        });
      }

      expect(yield* read(a.ref, other).pipe(Effect.flip)).toMatchObject({
        error: "Forbidden",
        status: 403,
      });

      const wrongCell = yield* Schema.decodeEffect(Admission.Params)({
        ...a.ref,
        recipientDid: other,
      });

      expect(yield* read(wrongCell, senderDid).pipe(Effect.flip)).toMatchObject(
        { error: "Forbidden", status: 403 }
      );

      const copied = yield* save(other, 3, "copy");
      expect(
        yield* read(copied.ref, recipientDid).pipe(Effect.flip)
      ).toMatchObject({ error: "AdmissionNotFound", status: 404 });
      const broken = yield* save(other, 4, "no-time");
      expect(
        yield* getAdmission(broken.ref, recipientDid).pipe(
          Effect.provide(storage.layer),
          Effect.flip
        )
      ).toMatchObject({ error: "MailboxUnavailable", status: 503 });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);
