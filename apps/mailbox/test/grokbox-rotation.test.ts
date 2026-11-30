// @effect-diagnostics asyncFunction:off -- Drives the grokbox rotation core against the real issuer route over node SQLite.
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Enroll from "@rat-king/lexicon/identity.enrollHost";
import * as Register from "@rat-king/lexicon/identity.register";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import * as Runtime from "@rat-king/lexicon/runtime";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import { Arbitrary, Effect, Layer, Option, Ref, Schema } from "effect";
import { expect } from "vitest";

import {
  enrol,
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

const maxRotations = 7;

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

const refused = (response: { status: number; body: string }) =>
  new RegistrarError({ reason: `HTTP ${response.status} ${response.body}` });

it.effect.prop(
  "after any number of rotations, mail to the alias resolves to the live generation within two hops",
  [
    Arbitrary.schema(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(maxRotations)
      )
    ),
  ],
  ([rotations]) =>
    Effect.gen(function* rotationChain() {
      const issuer = yield* testStoreFor("did:web:issuer.example.invalid");

      const mailboxes = new Map<string, Layer.Layer<MailboxStore>>();

      const names = [
        alias,
        ...Array.from({ length: maxRotations }, (_, index) =>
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

      const registrar = Layer.succeed(
        Registrar,
        Registrar.of({
          register: (name, document) =>
            Schema.decodeUnknownEffect(Schema.toEncoded(Runtime.Data))({
              document,
              name,
            }).pipe(
              Effect.orDie,
              Effect.flatMap((input) =>
                route(enrolHost, post(Register.Method.nsid, input))
              ),
              Effect.flatMap((response) =>
                response.status === 200
                  ? Schema.decodeUnknownEffect(
                      Schema.fromJsonString(Register.Output)
                    )(response.body).pipe(
                      Effect.orDie,
                      Effect.map((output) => output.did)
                    )
                  : Effect.fail(refused(response))
              )
            ),
          retire: (name, successor) =>
            route(
              enrolHost,
              post(Retire.Method.nsid, { name, successor })
            ).pipe(
              Effect.flatMap((response) =>
                response.status === 200
                  ? Effect.void
                  : Effect.fail(refused(response))
              )
            ),
        })
      );

      const saved = yield* Ref.make<readonly GenerationValue[]>([]);

      const ledger = Layer.succeed(
        Ledger,
        Ledger.of({
          read: Ref.get(saved),
          write: (generations) => Ref.set(saved, generations),
        })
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

      const aliasDocument = yield* route(
        enrolHost,
        post(Register.Method.nsid, {
          document: {
            authentication: [`${nameDid(didTemplate, alias)}#atproto`],
            id: nameDid(didTemplate, alias),
            keyAgreement: [],
            verificationMethod: [
              {
                controller: nameDid(didTemplate, alias),
                id: `${nameDid(didTemplate, alias)}#atproto`,
                publicKeyJwk: keysFor(998).signing,
              },
            ],
          },
          name: alias,
        })
      );

      expect(aliasDocument.status).toBe(200);

      const policy = { alias, didTemplate };

      for (let index = 1; index <= rotations; index += 1) {
        const outcome = yield* enrol(policy, keysFor(index)).pipe(
          Effect.provide(Layer.merge(registrar, ledger))
        );

        expect(outcome.name).toBe(generationName(alias, index));
        expect(outcome.forwarding).toBe("ok");

        if (index === 1) {
          const aliased = yield* route(
            operator,
            post(Retire.Method.nsid, {
              name: alias,
              successor: generationName(alias, 1),
            })
          );

          expect(aliased.status).toBe(200);
        }

        const resolved = yield* route(enrolHost, {
          input: undefined,
          method: "GET",
          nsid: ResolveRecipient.Method.nsid,
          params: { name: alias },
        });

        expect(resolved.status).toBe(200);

        const routeTo = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(ResolveRecipient.Output)
        )(resolved.body);

        expect(routeTo.name).toBe(generationName(alias, index));
        expect(routeTo.chain.length - 1).toBeLessThanOrEqual(2);
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: maxRotations } }
);
