import { Schema } from "effect";

const Coordinate = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)
);

export const PublicJwk = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kty: Schema.Literal("EC"),
  x: Coordinate,
  y: Coordinate,
});

export type PublicJwkValue = typeof PublicJwk.Type;

export const PublicKeys = Schema.Struct({
  agreement: PublicJwk,
  signing: PublicJwk,
});

export type PublicKeysValue = typeof PublicKeys.Type;

export const decodeKeys = Schema.decodeUnknownEffect(PublicKeys, {
  onExcessProperty: "error",
});

export const EnrolResponse = Schema.Struct({
  alias: Schema.String,
  config: Schema.Record(Schema.String, Schema.Json),
  did: Schema.String,
  forwarding: Schema.String,
  generation: Schema.Int,
  name: Schema.String,
  rotated: Schema.Boolean,
});

export type EnrolResponseValue = typeof EnrolResponse.Type;

export const Refusal = Schema.Struct({
  error: Schema.String,
  reason: Schema.String,
});

export const KitManifest = Schema.Struct({
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  dirty: Schema.Boolean,
  kit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  node: Schema.Struct({
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    tarball: Schema.String,
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/u)),
  }),
});

export type KitManifestValue = typeof KitManifest.Type;

export const PROBE_HEADER = "x-grokbox-enrol";
