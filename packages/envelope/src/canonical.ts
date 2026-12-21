import { decode, encode } from "@ipld/dag-cbor";
import type * as Defs from "@rat-king/lexicon/defs";
import * as Runtime from "@rat-king/lexicon/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { concatenate } from "./bytes.ts";
import { EnvelopeFailure } from "./failure.ts";

export { concatenate } from "./bytes.ts";

export const suite = Object.freeze({ aeadId: 1, kdfId: 1, kemId: 16 });

export const plaintextSuite = Object.freeze({
  aeadId: 0,
  kdfId: 0,
  kemId: 0,
});

export const plaintextEnc = () => Uint8Array.of(0);

export const signatureDomain = new TextEncoder().encode(
  "sh.mschf.ratking.signature.v1\0"
);

const aadDomain = new TextEncoder().encode("sh.mschf.ratking.aad.v1\0");

export const equalBytes = (left: Uint8Array, right: Uint8Array) => {
  if (left.length !== right.length) {
    return false;
  }

  let offset = 0;

  if (left.length >= 16) {
    const a = new DataView(left.buffer, left.byteOffset, left.byteLength);
    const b = new DataView(right.buffer, right.byteOffset, right.byteLength);

    for (; offset + 4 <= left.length; offset += 4) {
      if (a.getUint32(offset) !== b.getUint32(offset)) {
        return false;
      }
    }
  }

  for (; offset < left.length; offset += 1) {
    if (left[offset] !== right[offset]) {
      return false;
    }
  }

  return true;
};

const parseData = Schema.decodeUnknownEffect(Schema.toType(Runtime.Data));

export const canonical = (value: Runtime.LexValue): Uint8Array => encode(value);

const empty = new Uint8Array(0);

const single = new Uint8Array(1);

const canonicalWithByteField = (
  bytes: Uint8Array,
  value: Runtime.LexMap,
  key: string,
  field: Uint8Array
) => {
  const short = canonical({ ...value, [key]: empty });
  const probe = canonical({ ...value, [key]: single });
  const start = short.findIndex((byte, index) => byte !== probe[index]);
  const header = canonical(field.length);
  header[0] = (header[0] ?? 0) + 0x40;
  const body = start + header.length;
  const end = body + field.length;

  return (
    start !== -1 &&
    short[start] === 0x40 &&
    probe[start] === 0x41 &&
    bytes.length === short.length - 1 + header.length + field.length &&
    equalBytes(bytes.subarray(0, start), short.subarray(0, start)) &&
    equalBytes(bytes.subarray(start, body), header) &&
    equalBytes(bytes.subarray(body, end), field) &&
    equalBytes(bytes.subarray(end), short.subarray(start + 1))
  );
};

const isMap = (value: Runtime.LexValue): value is Runtime.LexMap =>
  value !== null &&
  !(value instanceof Uint8Array) &&
  Schema.is(Schema.ObjectKeyword)(value) &&
  !Array.isArray(value) &&
  !Schema.is(Runtime.Cid)(value);

const isCanonical = (bytes: Uint8Array, value: Runtime.LexValue) => {
  if (bytes.length >= 32_768 && isMap(value)) {
    for (const key of ["canonicalSigningBytes", "body"]) {
      const field = value[key];

      if (field instanceof Uint8Array && field.length > bytes.length / 2) {
        return canonicalWithByteField(bytes, value, key, field);
      }
    }
  }

  return equalBytes(bytes, canonical(value));
};

export const canonicalDecode = Effect.fn("Envelope.canonicalDecode")(
  function* canonicalDecode(bytes: Uint8Array) {
    const value = yield* Effect.try({
      catch: () => new EnvelopeFailure({ reason: "Invalid CBOR" }),
      try: () => decode(bytes),
    });

    const parsed = yield* parseData(value).pipe(
      Effect.mapError(
        () => new EnvelopeFailure({ reason: "Invalid data model" })
      )
    );

    if (!isCanonical(bytes, parsed)) {
      return yield* Effect.fail(
        new EnvelopeFailure({ reason: "Noncanonical CBOR" })
      );
    }

    return parsed;
  }
);

export const signingBytes = (payload: Defs.SigningPayloadValue) =>
  concatenate(signatureDomain, canonical(payload));

export const aadBytes = (
  envelope: Pick<
    Defs.EncryptedEnvelopeValue,
    "version" | "suite" | "enc" | "aad"
  >
) =>
  concatenate(
    aadDomain,
    canonical({
      aad: envelope.aad,
      enc: envelope.enc,
      suite: envelope.suite,
      version: envelope.version,
    })
  );

export const plaintext = (
  envelope: Pick<Defs.EncryptedEnvelopeValue, "version" | "suite">
) =>
  envelope.version === 1 &&
  equalBytes(canonical(envelope.suite), canonical(plaintextSuite));

export const supported = (
  envelope: Pick<Defs.EncryptedEnvelopeValue, "version" | "suite">
) =>
  plaintext(envelope) ||
  (envelope.version === 1 &&
    equalBytes(canonical(envelope.suite), canonical(suite)));
