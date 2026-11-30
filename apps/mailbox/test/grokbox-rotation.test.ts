// @effect-diagnostics asyncFunction:off -- Drives the grokbox rotation core and its issuer adapter against the real issuer route over node SQLite.
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Enroll from "@rat-king/lexicon/identity.enrollHost";
import * as Register from "@rat-king/lexicon/identity.register";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import {
  Arbitrary,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { registrarOver } from "../../../tools/grokbox/enrol/adapters.ts";
import {
  documentFor,
  enrol,
  fingerprintOf,
  generationName,
  Ledger,
  Registrar,
  RegistrarError,
} from "../../../tools/grokbox/enrol/rotation.ts";
import type { GenerationValue } from "../../../tools/grokbox/enrol/rotation.ts";
import { Caller } from "../src/caller.ts";
import { nameDid } from "../src/issuer-policy.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { issuerStore } from "../src/issuer-store.ts";
import {
  DocumentRegistry,
  issuerHandlers,
  issuerRoute,
} from "../src/issuer.ts";
import { storeDocument } from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import { storeRetirements, testStoreFor } from "./helpers.ts";

const didTemplate = "did:web:{agent}.pi.example.invalid";

const operator = "did:web:operator.example.invalid";

const enrolHost = "did:web:enrol-host.example.invalid";

const alias = "grokbot/rebuild-test";

const maxGenerations = 12;

const post = (nsid: string, input: XrpcRequest["input"]): XrpcRequest => ({
  input,
  method: "POST",
  nsid,
  params: undefined,
});

const keysFor = (index: number) => {
  const coordinate = (tag: string) =>
    `${tag}${String(index)}`.padEnd(43, "A").slice(0, 43);

  return {
    agreement: {
      crv: "P-256" as const,
      kty: "EC" as const,
      x: coordinate("ax"),
      y: coordinate("ay"),
    },
    signing: {
      crv: "P-256" as const,
      kty: "EC" as const,
      x: coordinate("sx"),
      y: coordinate("sy"),
    },
  };
};

const Body = Schema.fromJsonString(Schema.Json);

const issuerWorld = Effect.gen(function* issuerWorld() {
  const issuer = yield* testStoreFor("did:web:issuer.example.invalid");

  const mailboxes = new Map<string, Layer.Layer<MailboxStore>>();

  const names = [
    alias,
    ...Array.from({ length: maxGenerations }, (_, index) =>
      generationName(alias, index + 1)
    ),
  ];

  for (const did of [
    enrolHost,
    ...names.map((name) => nameDid(didTemplate, name)),
  ]) {
    mailboxes.set(did, (yield* testStoreFor(did)).layer);
  }

  const mailbox = (did: string) => {
    const layer = mailboxes.get(did);

    if (layer === undefined) {
      return Effect.die(new Error(`Unknown mailbox ${did}`));
    }

    return MailboxStore.pipe(Effect.provide(layer));
  };

  const registry = Layer.succeed(
    DocumentRegistry,
    DocumentRegistry.of({
      put: Effect.fn("TestRegistry.put")(function* put(
        document: PublicDocument
      ) {
        const store = yield* mailbox(document.id);

        const decoded = yield* Schema.decodeUnknownEffect(Defs.DidDocument)(
          document
        ).pipe(Effect.orDie);

        yield* store.transaction((tx) => {
          storeDocument(tx, [], decoded);
        });
      }),
    })
  );

  const route = (caller: string, request: XrpcRequest) =>
    issuerRoute(request).pipe(
      Effect.provide(
        issuerHandlers({
          config: Option.some({ didTemplate, reserved: [] }),
          operators: [operator],
          staticDids: new Set(),
        }).pipe(
          Layer.provide(issuerStore(issuer.sql)),
          Layer.provide(registry),
          Layer.provide(storeRetirements(mailbox, issuerStore(issuer.sql))),
          Layer.provide(Layer.succeed(Caller, { did: caller }))
        )
      )
    );

  const enrolled = yield* route(
    operator,
    post(Enroll.Method.nsid, {
      document: {
        authentication: [`${enrolHost}#atproto`],
        id: enrolHost,
        keyAgreement: [`${enrolHost}#encryption`],
        verificationMethod: [
          {
            controller: enrolHost,
            id: `${enrolHost}#atproto`,
            publicKeyJwk: keysFor(999).signing,
          },
        ],
      },
    })
  );

  expect(enrolled.status).toBe(200);

  const aliasDid = nameDid(didTemplate, alias);

  const aliasRow = yield* route(
    enrolHost,
    post(Register.Method.nsid, {
      document: {
        authentication: [`${aliasDid}#atproto`],
        id: aliasDid,
        keyAgreement: [],
        verificationMethod: [
          {
            controller: aliasDid,
            id: `${aliasDid}#atproto`,
            publicKeyJwk: keysFor(998).signing,
          },
        ],
      },
      name: alias,
    })
  );

  expect(aliasRow.status).toBe(200);

  const registrar = registrarOver((request) =>
    route(enrolHost, request).pipe(
      Effect.flatMap((response) =>
        Schema.decodeUnknownEffect(Body)(response.body).pipe(
          Effect.map((body) => ({ body, status: response.status }))
        )
      ),
      Effect.mapError(
        () => new RegistrarError({ reason: "issuer route failed" })
      )
    )
  );

  const resolve = (name: string) =>
    route(enrolHost, {
      input: undefined,
      method: "GET",
      nsid: ResolveRecipient.Method.nsid,
      params: { name },
    }).pipe(
      Effect.flatMap((response) =>
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(ResolveRecipient.Output)
        )(response.body)
      )
    );

  return { registrar, resolve, route };
});

it.effect.prop(
  "re-registering a generation with an identical document is a repeat; another key is NameTaken",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 }))
    ),
  ],
  ([repeats]) =>
    Effect.gen(function* idempotent() {
      const { registrar } = yield* issuerWorld;

      const name = generationName(alias, 1);

      const did = nameDid(didTemplate, name);

      for (let index = 0; index < repeats; index += 1) {
        expect(
          yield* registrar.register(name, documentFor(did, keysFor(1)))
        ).toBe(did);
      }

      const taken = yield* registrar
        .register(name, documentFor(did, keysFor(2)))
        .pipe(Effect.flip);

      expect(taken._tag).toBe("NameTaken");

      expect(yield* registrar.rows(alias)).toEqual([
        { fingerprint: fingerprintOf(keysFor(1)), name },
      ]);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 4 } }
);

const Step = Schema.Struct({
  fault: Schema.Literals(["none", "none", "lose-ledger", "lose-response"]),
  key: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 0 })),
});

it.effect.prop(
  "enrol over the real issuer survives lost ledgers and lost responses: one row per key, old keys refused, the alias resolves to the newest row within two hops",
  [Arbitrary.schema(Schema.Array(Step).check(Schema.isMaxLength(9)))],
  ([steps]) =>
    Effect.gen(function* rotationModel() {
      const { registrar, resolve, route } = yield* issuerWorld;

      const saved = yield* Ref.make<readonly GenerationValue[]>([]);

      const ledger = Ledger.of({
        read: Ref.get(saved),
        write: (generations) => Ref.set(saved, generations),
      });

      let loseResponse = false;

      const faulty = Registrar.of({
        ...registrar,
        register: (name, document) =>
          registrar.register(name, document).pipe(
            Effect.flatMap((did) => {
              if (!loseResponse) {
                return Effect.succeed(did);
              }

              loseResponse = false;

              return Effect.fail(
                new RegistrarError({ reason: "response lost" })
              );
            })
          ),
      });

      const run = (index: number) =>
        enrol({ alias, didTemplate }, keysFor(index)).pipe(
          Effect.provideService(Ledger, ledger),
          Effect.provideService(Registrar, faulty),
          Effect.result
        );

      const history: number[] = [];

      let aliased = false;

      for (const step of steps) {
        if (step.fault === "lose-ledger") {
          yield* Ref.set(saved, []);
        }

        loseResponse = step.fault === "lose-response";

        const position = history.indexOf(step.key);

        const result = yield* run(step.key);

        const lost = step.fault === "lose-response" && !loseResponse;

        loseResponse = false;

        if (position !== -1 && position < history.length - 1) {
          expect(
            Result.isFailure(result) &&
              Predicate.isTagged(result.failure, "KeyRetired")
          ).toBe(true);

          continue;
        }

        if (lost) {
          expect(Result.isFailure(result)).toBe(true);

          if (position === -1) {
            history.push(step.key);
          }

          continue;
        }

        expect(Result.isSuccess(result)).toBe(true);

        if (Result.isFailure(result)) {
          continue;
        }

        if (position === -1) {
          history.push(step.key);
        }

        expect(result.success.name).toBe(generationName(alias, history.length));
        expect(result.success.forwarding).toBe("ok");

        if (!aliased) {
          const retired = yield* route(
            operator,
            post(Retire.Method.nsid, {
              name: alias,
              successor: result.success.name,
            })
          );

          expect(retired.status).toBe(200);

          aliased = true;
        }

        const routed = yield* resolve(alias);

        expect(routed.name).toBe(generationName(alias, history.length));
        expect(routed.chain.length - 1).toBeLessThanOrEqual(2);
      }

      const rows = yield* registrar.rows(alias);

      expect(rows.map((row) => row.name).toSorted()).toEqual(
        history.map((_, index) => generationName(alias, index + 1)).toSorted()
      );
      expect(rows.map((row) => row.fingerprint).toSorted()).toEqual(
        history.map((key) => fingerprintOf(keysFor(key))).toSorted()
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 40 } }
);

it.effect.prop(
  "after five or more rotations with no faults, mail to the alias resolves to the live generation within two hops",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 5 }))
    ),
  ],
  ([rotations]) =>
    Effect.gen(function* longChain() {
      const { registrar, resolve, route } = yield* issuerWorld;

      const saved = yield* Ref.make<readonly GenerationValue[]>([]);

      const services = Layer.merge(
        Layer.succeed(Registrar, registrar),
        Layer.succeed(
          Ledger,
          Ledger.of({
            read: Ref.get(saved),
            write: (generations) => Ref.set(saved, generations),
          })
        )
      );

      for (let index = 1; index <= rotations; index += 1) {
        const outcome = yield* enrol(
          { alias, didTemplate },
          keysFor(index)
        ).pipe(Effect.provide(services));

        expect(outcome.name).toBe(generationName(alias, index));

        if (index === 1) {
          expect(
            (yield* route(
              operator,
              post(Retire.Method.nsid, {
                name: alias,
                successor: generationName(alias, 1),
              })
            )).status
          ).toBe(200);
        }
      }

      const routed = yield* resolve(alias);

      expect(routed.name).toBe(generationName(alias, rotations));
      expect(routed.chain.length - 1).toBeLessThanOrEqual(2);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 4 } }
);
