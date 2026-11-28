import { it } from "@effect/vitest";
import type * as Defs from "@rat-king/lexicon/defs";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { acceptDelegated, DelegatedCopy } from "../src/delegation.ts";
import type { DelegatedCopyValue } from "../src/delegation.ts";
import { MailboxStore } from "../src/store.ts";
import { testStoreFor } from "./helpers.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 700, minimum: 1 }));

const recipient = "did:web:delegate.example.invalid";

const sender = "did:web:sender.example.invalid";

const original = "3jzfcijpj2z2a";

const copyId = "3jzfcijpj2z2b";

const plain = { aeadId: 0, kdfId: 0, kemId: 0 };

const makeCopy = (i: number, suite = plain) =>
  Schema.decodeUnknownSync(DelegatedCopy)({
    copyId,
    delegateDid: recipient,
    delegatedFor: `fixture/row-${i}`,
    envelope: {
      aad: {
        messageId: original,
        recipientDid: "did:web:original.example.invalid",
        recipientKeyId: "did:web:original.example.invalid#encryption",
        senderDid: sender,
      },
      ciphertext: { $bytes: "AQ==" },
      enc: { $bytes: "AQ==" },
      suite,
      version: 1,
    },
    originalId: original,
  });

const fixture = (address = recipient) =>
  Effect.map(testStoreFor(address), ({ layer, sql }) => ({ layer, sql }));

const stored = (copy: DelegatedCopyValue) =>
  MailboxStore.use((store) =>
    store.transaction((tx) => ({
      copy: tx.get(sender, copy.copyId),
      seq: tx.watermark(),
    }))
  );

it.effect.prop(
  "a delegated copy must carry the original envelope's actual TID",
  [n],
  ([i]) =>
    Effect.gen(function* sameOriginal() {
      const { layer } = yield* fixture();
      const copy = { ...makeCopy(i), originalId: "3jzfcijpj2z2c" };
      expect(
        yield* acceptDelegated(copy).pipe(Effect.provide(layer), Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(yield* stored(copy).pipe(Effect.provide(layer))).toEqual({
        copy: undefined,
        seq: 0,
      });
    })
);

it.effect.prop("the delivered copy cannot reuse the original TID", [n], ([i]) =>
  Effect.gen(function* distinctCopy() {
    const { layer } = yield* fixture();
    const copy = { ...makeCopy(i), copyId: original };
    expect(
      yield* acceptDelegated(copy).pipe(Effect.provide(layer), Effect.flip)
    ).toMatchObject({ error: "InvalidRequest" });
    expect(yield* stored(copy).pipe(Effect.provide(layer))).toEqual({
      copy: undefined,
      seq: 0,
    });
  })
);

it.effect.prop(
  "opaque copies do not enter the delegated plaintext custody path",
  [n],
  ([i]) =>
    Effect.gen(function* opaqueCopy() {
      const { layer } = yield* fixture();
      const copy = makeCopy(i, { aeadId: 1, kdfId: 1, kemId: 32 });
      expect(
        yield* acceptDelegated(copy).pipe(Effect.provide(layer), Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(yield* stored(copy).pipe(Effect.provide(layer))).toEqual({
        copy: undefined,
        seq: 0,
      });
    })
);

it.effect.prop(
  "a delegate copy is recorded for its target cell, not for another cell with a writable mailbox",
  [n],
  ([i]) =>
    Effect.gen(function* boundRecipient() {
      const { layer } = yield* fixture(`did:web:other${i}.example.invalid`);
      const copy = makeCopy(i);
      expect(
        yield* acceptDelegated(copy).pipe(Effect.provide(layer), Effect.flip)
      ).toMatchObject({ error: "Forbidden", status: 403 });
      expect(yield* stored(copy).pipe(Effect.provide(layer))).toEqual({
        copy: undefined,
        seq: 0,
      });
    })
);

it.effect.prop(
  "reusing a delivered copy ID with a different desk conflicts without replacing original attribution",
  [n, n],
  ([i, gap]) =>
    Effect.gen(function* differentDesk() {
      const { layer } = yield* fixture();
      const copy = makeCopy(i);
      yield* acceptDelegated(copy).pipe(Effect.provide(layer));
      expect(
        yield* acceptDelegated({
          ...copy,
          delegatedFor: `fixture/row-${i + gap}`,
        }).pipe(Effect.provide(layer), Effect.flip)
      ).toMatchObject({ error: "Conflict", status: 409 });
      expect(yield* stored(copy).pipe(Effect.provide(layer))).toMatchObject({
        copy: { admission: { delegatedFor: copy.delegatedFor } },
        seq: 1,
      });
    })
);

it.effect.prop(
  "reusing a delivered copy ID with changed envelope bytes cannot overwrite the delivery",
  [n],
  ([i]) =>
    Effect.gen(function* changedEnvelope() {
      const { layer } = yield* fixture();
      const copy = makeCopy(i);
      yield* acceptDelegated(copy).pipe(Effect.provide(layer));

      const envelope: Defs.EncryptedEnvelopeValue = {
        ...copy.envelope,
        ciphertext: new Uint8Array([2, i % 256]),
      };

      expect(
        yield* acceptDelegated({ ...copy, envelope }).pipe(
          Effect.provide(layer),
          Effect.flip
        )
      ).toMatchObject({ error: "Conflict", status: 409 });
      expect(yield* stored(copy).pipe(Effect.provide(layer))).toMatchObject({
        copy: { envelope: copy.envelope },
        seq: 1,
      });
    })
);

it.effect.prop(
  "retirement blocks a new delegated copy without consuming a sequence",
  [n],
  ([i]) =>
    Effect.gen(function* unavailableDelegate() {
      const retired = yield* fixture();
      const copy = makeCopy(i);
      yield* MailboxStore.use((store) =>
        store.transaction((tx) => {
          tx.setRetirement({
            by: recipient,
            name: `fixture/delegate-${i}`,
            retiredAt: i,
          });
        })
      ).pipe(Effect.provide(retired.layer));
      expect(
        yield* acceptDelegated(copy).pipe(
          Effect.provide(retired.layer),
          Effect.flip
        )
      ).toMatchObject({ error: "Retired" });
      expect(yield* stored(copy).pipe(Effect.provide(retired.layer))).toEqual({
        copy: undefined,
        seq: 0,
      });
    })
);
