/* oxlint-disable eslint/max-classes-per-file -- Rotation owns its two ports and their typed failures. */
import { Context, Effect, Schema } from "effect";

import type { PublicKeysValue } from "./contract.ts";

export class RegistrarError extends Schema.TaggedError<RegistrarError>()(
  "RegistrarError",
  { reason: Schema.String }
) {}

export class LedgerError extends Schema.TaggedError<LedgerError>()(
  "LedgerError",
  { reason: Schema.String }
) {}

export class KeyRetired extends Schema.TaggedError<KeyRetired>()("KeyRetired", {
  row: Schema.String,
}) {}

export const Generation = Schema.Struct({
  did: Schema.String,
  fingerprint: Schema.String,
  forwarded: Schema.Boolean,
  generation: Schema.Int,
  name: Schema.String,
  registered: Schema.Boolean,
});

export type GenerationValue = typeof Generation.Type;

export const Generations = Schema.Array(Generation);

export interface PublicDocument {
  readonly authentication: readonly string[];
  readonly id: string;
  readonly keyAgreement: readonly string[];
  readonly verificationMethod: readonly {
    readonly controller: string;
    readonly id: string;
    readonly publicKeyJwk: {
      readonly crv: string;
      readonly kty: string;
      readonly x: string;
      readonly y: string;
    };
  }[];
}

export class Registrar extends Context.Service<
  Registrar,
  {
    readonly register: (
      name: string,
      document: PublicDocument
    ) => Effect.Effect<string, RegistrarError>;
    readonly retire: (
      name: string,
      successor: string
    ) => Effect.Effect<void, RegistrarError>;
  }
>()("grokbox/Registrar") {}

export class Ledger extends Context.Service<
  Ledger,
  {
    readonly read: Effect.Effect<readonly GenerationValue[], LedgerError>;
    readonly write: (
      generations: readonly GenerationValue[]
    ) => Effect.Effect<void, LedgerError>;
  }
>()("grokbox/Ledger") {}

export interface RotationPolicy {
  readonly alias: string;
  readonly didTemplate: string;
}

export const generationName = (alias: string, generation: number) =>
  `${alias}-g${generation}`;

export const didOf = (template: string, name: string) =>
  template.replace("{agent}", name.replace("/", "."));

export const fingerprintOf = (keys: PublicKeysValue) =>
  [keys.signing.x, keys.signing.y, keys.agreement.x, keys.agreement.y].join(
    "."
  );

export const documentFor = (
  did: string,
  keys: PublicKeysValue
): PublicDocument => ({
  authentication: [`${did}#atproto`],
  id: did,
  keyAgreement: [`${did}#encryption`],
  verificationMethod: [
    {
      controller: did,
      id: `${did}#atproto`,
      publicKeyJwk: {
        crv: keys.signing.crv,
        kty: keys.signing.kty,
        x: keys.signing.x,
        y: keys.signing.y,
      },
    },
    {
      controller: did,
      id: `${did}#encryption`,
      publicKeyJwk: {
        crv: keys.agreement.crv,
        kty: keys.agreement.kty,
        x: keys.agreement.x,
        y: keys.agreement.y,
      },
    },
  ],
});

const target = (
  policy: RotationPolicy,
  generations: readonly GenerationValue[],
  fingerprint: string
) => {
  const last = generations.at(-1);

  if (last !== undefined && last.fingerprint === fingerprint) {
    return { earlier: generations.slice(0, -1), rotated: false, slot: last };
  }

  if (last !== undefined && !last.registered) {
    return {
      earlier: generations.slice(0, -1),
      rotated: true,
      slot: { ...last, fingerprint, forwarded: false },
    };
  }

  const generation = (last?.generation ?? 0) + 1;

  const name = generationName(policy.alias, generation);

  return {
    earlier: generations,
    rotated: true,
    slot: {
      did: didOf(policy.didTemplate, name),
      fingerprint,
      forwarded: false,
      generation,
      name,
      registered: false,
    },
  };
};

export const enrol = Effect.fn("Grokbox.enrol")(function* enrol(
  policy: RotationPolicy,
  keys: PublicKeysValue
) {
  const ledger = yield* Ledger;

  const registrar = yield* Registrar;

  const fingerprint = fingerprintOf(keys);

  const generations = yield* ledger.read;

  const retired = generations
    .slice(0, -1)
    .find((entry) => entry.fingerprint === fingerprint);

  if (retired !== undefined) {
    return yield* new KeyRetired({ row: retired.name });
  }

  const { earlier, rotated, slot } = target(policy, generations, fingerprint);

  const save = (entry: GenerationValue) => ledger.write([...earlier, entry]);

  const answer = (entry: GenerationValue, forwarding: string) => ({
    alias: policy.alias,
    did: entry.did,
    forwarding,
    generation: entry.generation,
    name: entry.name,
    rotated,
  });

  if (slot.registered && slot.forwarded) {
    return answer(slot, "ok");
  }

  yield* save(slot);

  const did = yield* registrar.register(slot.name, documentFor(slot.did, keys));

  if (did !== slot.did) {
    return yield* new RegistrarError({
      reason: `Issuer bound ${slot.name} to ${did}, not ${slot.did}`,
    });
  }

  const registered = { ...slot, registered: true };

  yield* save(registered);

  const failures: string[] = [];

  for (const entry of earlier.filter((item) => item.registered)) {
    yield* registrar.retire(entry.name, slot.name).pipe(
      Effect.catchTag("RegistrarError", (error) =>
        Effect.sync(() => {
          failures.push(`${entry.name}: ${error.reason}`);
        })
      )
    );
  }

  const forwarded = { ...registered, forwarded: failures.length === 0 };

  yield* save(forwarded);

  return answer(forwarded, failures.length === 0 ? "ok" : failures.join("; "));
});
