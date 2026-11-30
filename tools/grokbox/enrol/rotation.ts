/* oxlint-disable eslint/max-classes-per-file -- Rotation owns its two ports and their typed failures. */
import { Context, Effect, Schema } from "effect";

import type { PublicKeysValue } from "./contract.ts";

export class RegistrarError extends Schema.TaggedError<RegistrarError>()(
  "RegistrarError",
  { code: Schema.optionalKey(Schema.String), reason: Schema.String }
) {}

export class LedgerError extends Schema.TaggedError<LedgerError>()(
  "LedgerError",
  { reason: Schema.String }
) {}

export class KeyRetired extends Schema.TaggedError<KeyRetired>()("KeyRetired", {
  row: Schema.String,
}) {}

export class NameTaken extends Schema.TaggedError<NameTaken>()("NameTaken", {
  row: Schema.String,
}) {}

export const Row = Schema.Struct({
  fingerprint: Schema.String,
  name: Schema.String,
});

export type RowValue = typeof Row.Type;

export const Generation = Schema.Struct({
  did: Schema.String,
  fingerprint: Schema.String,
  forwarded: Schema.Boolean,
  generation: Schema.Int,
  name: Schema.String,
  registered: Schema.Boolean,
  stableId: Schema.optionalKey(Schema.String),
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
    ) => Effect.Effect<string, RegistrarError | NameTaken>;
    readonly rows: (
      alias: string
    ) => Effect.Effect<readonly RowValue[], RegistrarError>;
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

export const generationOf = (alias: string, name: string) => {
  const prefix = `${alias}-g`;

  const digits = name.startsWith(prefix) ? name.slice(prefix.length) : "";

  return /^[1-9]\d{0,8}$/u.test(digits) ? Number(digits) : undefined;
};

interface DocumentKeys {
  readonly verificationMethod: readonly {
    readonly id: string;
    readonly publicKeyJwk?: { readonly x?: string; readonly y?: string };
  }[];
}

export const fingerprintOfDocument = (document: DocumentKeys) => {
  const key = (fragment: string) =>
    document.verificationMethod.find((method) =>
      method.id.endsWith(`#${fragment}`)
    )?.publicKeyJwk;

  const signing = key("atproto");

  const agreement = key("encryption");

  return [signing?.x, signing?.y, agreement?.x, agreement?.y].every(
    (part) => part !== undefined && part.length > 0
  )
    ? [signing?.x, signing?.y, agreement?.x, agreement?.y].join(".")
    : "";
};

const withStableId = (
  entry: GenerationValue,
  stableId: string | undefined
): GenerationValue => {
  if (stableId === undefined) {
    return entry;
  }

  return { ...entry, stableId };
};

const settledInLedger = (
  generations: readonly GenerationValue[],
  fingerprint: string
) => {
  const last = generations.at(-1);

  return last !== undefined &&
    last.fingerprint === fingerprint &&
    last.registered &&
    last.forwarded
    ? last
    : undefined;
};

const targetOf = (
  alias: string,
  listed: readonly RowValue[],
  fingerprint: string
) => {
  const rows = listed
    .flatMap((row) => {
      const generation = generationOf(alias, row.name);

      return generation === undefined ? [] : [{ ...row, generation }];
    })
    .toSorted((left, right) => left.generation - right.generation);

  const top = rows.at(-1);

  const mine = rows.find((row) => row.fingerprint === fingerprint);

  if (mine !== undefined && mine.generation !== top?.generation) {
    return { retired: mine.name } as const;
  }

  const generation = mine?.generation ?? (top?.generation ?? 0) + 1;

  return {
    earlier: rows.filter((row) => row.generation < generation),
    generation,
    rotated: mine === undefined,
  } as const;
};

const forwardEarlier = Effect.fn("Grokbox.forwardEarlier")(
  function* forwardEarlier(
    earlier: readonly { readonly name: string }[],
    successor: string
  ) {
    const registrar = yield* Registrar;

    const failures: string[] = [];

    for (const row of earlier) {
      yield* registrar.retire(row.name, successor).pipe(
        Effect.catchTag("RegistrarError", (error) =>
          Effect.sync(() => {
            failures.push(`${row.name}: ${error.reason}`);
          })
        )
      );
    }

    return failures;
  }
);

export const enrol = Effect.fn("Grokbox.enrol")(function* enrol(
  policy: RotationPolicy,
  keys: PublicKeysValue,
  stableId?: string
) {
  const ledger = yield* Ledger;

  const registrar = yield* Registrar;

  const fingerprint = fingerprintOf(keys);

  const generations = yield* ledger.read;

  const previous = generations.at(-1)?.stableId;

  const nodeChanged =
    stableId !== undefined && previous !== undefined && previous !== stableId;

  const observed = stableId ?? previous;

  const answer = (
    entry: GenerationValue,
    forwarding: string,
    rotated: boolean
  ) => ({
    alias: policy.alias,
    did: entry.did,
    forwarding,
    generation: entry.generation,
    name: entry.name,
    nodeChanged,
    rotated,
  });

  const settled = settledInLedger(generations, fingerprint);

  if (settled !== undefined) {
    if (observed !== settled.stableId) {
      yield* ledger.write([
        ...generations.slice(0, -1),
        withStableId(settled, observed),
      ]);
    }

    return answer(settled, "ok", false);
  }

  const retired = generations
    .slice(0, -1)
    .find((entry) => entry.fingerprint === fingerprint);

  if (retired !== undefined) {
    return yield* new KeyRetired({ row: retired.name });
  }

  const target = targetOf(
    policy.alias,
    yield* registrar.rows(policy.alias),
    fingerprint
  );

  if ("retired" in target) {
    return yield* new KeyRetired({ row: target.retired });
  }

  const name = generationName(policy.alias, target.generation);

  const did = didOf(policy.didTemplate, name);

  const known = target.earlier.map((row) => ({
    did: didOf(policy.didTemplate, row.name),
    fingerprint: row.fingerprint,
    forwarded: false,
    generation: row.generation,
    name: row.name,
    registered: true,
  }));

  const pending = withStableId(
    {
      did,
      fingerprint,
      forwarded: false,
      generation: target.generation,
      name,
      registered: false,
    },
    observed
  );

  yield* ledger.write([...known, pending]);

  const bound = yield* registrar.register(name, documentFor(did, keys)).pipe(
    Effect.catchTag("NameTaken", (error) =>
      Effect.fail(
        new RegistrarError({
          reason: `${error.row} was bound to another key meanwhile; run the rebuild again`,
        })
      )
    )
  );

  if (bound !== did) {
    return yield* new RegistrarError({
      reason: `Issuer bound ${name} to ${bound}, not ${did}`,
    });
  }

  const failures = yield* forwardEarlier(target.earlier, name);

  const forwarded = failures.length === 0;

  const current = { ...pending, forwarded, registered: true };

  yield* ledger.write([
    ...known.map((row) => ({ ...row, forwarded })),
    current,
  ]);

  return answer(
    current,
    forwarded ? "ok" : failures.join("; "),
    target.rotated
  );
});
