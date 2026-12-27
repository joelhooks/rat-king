// @effect-diagnostics asyncFunction:off -- fast-check async commands drive the real issuer route over node SQLite.
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Enroll from "@rat-king/lexicon/identity.enrollHost";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as ListRetired from "@rat-king/lexicon/identity.listRetired";
import * as Register from "@rat-king/lexicon/identity.register";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import * as SetSuccessor from "@rat-king/lexicon/identity.setSuccessor";
import * as Unretire from "@rat-king/lexicon/identity.unretireName";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import {
  Arbitrary,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as fc from "fast-check";
import { expect } from "vitest";

import { identity } from "../../../packages/mailbox-client/test/identity.ts";
import {
  AgentName as PiAgentName,
  didFor,
} from "../../../packages/ratking-client/src/name.ts";
import { retireName as retireFromCli } from "../cli/retire.ts";
import { SecretStore } from "../cli/secrets.ts";
import { Caller } from "../src/caller.ts";
import { backfillDocumentJson } from "../src/directory-backfill.ts";
import {
  AgentName,
  decideRegistration,
  fingerprint,
  nameDid,
} from "../src/issuer-policy.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import {
  DocumentRegistry,
  issuerHandlers,
  issuerRoute,
  NamedCell,
} from "../src/issuer.ts";
import { projectionViews } from "../src/list-names.ts";
import { storeDocument } from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import { TestFailure } from "./celld.ts";
import { storeRetirements, testStoreFor } from "./helpers.ts";

const didTemplate = "did:web:{agent}.pi.example.invalid";

const publicDocument = (did: string, variant: number): PublicDocument => ({
  authentication: [`${did}#atproto`],
  id: did,
  keyAgreement: [`${did}#encryption`],
  verificationMethod: [
    {
      controller: did,
      id: `${did}#atproto`,
      publicKeyJwk: { crv: "P-256", kty: "EC", x: `x${variant}`, y: "y" },
    },
  ],
});

it.effect.prop(
  "the issuer accepts exactly pi-ratking's names and derives pi-ratking's DID",
  [
    Arbitrary.schema(
      Schema.Union([PiAgentName, Schema.String.check(Schema.isMaxLength(40))])
    ),
  ],
  ([name]) =>
    Effect.sync(() => {
      const did = didFor(didTemplate, {}, name);

      const decision = decideRegistration(
        { didTemplate, reserved: [] },
        {
          document: publicDocument(did, 0),
          enrolled: true,
          host: "did:web:host.example.invalid",
          name,
        },
        new Set()
      );

      expect(Result.isSuccess(decision)).toBe(Schema.is(PiAgentName)(name));

      if (Result.isSuccess(decision)) {
        expect(decision.success.did).toBe(did);
      } else {
        expect(decision.failure).toBe("InvalidName");
      }
    })
);

it.effect.prop(
  "distinct names never share a DID",
  [Arbitrary.schema(AgentName), Arbitrary.schema(AgentName)],
  ([left, right]) =>
    Effect.sync(() => {
      expect(nameDid(didTemplate, left) === nameDid(didTemplate, right)).toBe(
        left === right
      );
    })
);

it.effect.prop(
  "a reserved name is refused whatever its document or prior binding",
  [
    Arbitrary.schema(AgentName),
    Arbitrary.schema(Schema.Array(AgentName)),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([name, others, bound]) =>
    Effect.sync(() => {
      const did = nameDid(didTemplate, name);
      const host = "did:web:host.example.invalid";

      const decision = decideRegistration(
        { didTemplate, reserved: [...others, name] },
        { document: publicDocument(did, 0), enrolled: true, host, name },
        new Set(),
        bound ? { did, fingerprint: "", host } : undefined
      );

      expect(decision).toEqual(Result.fail("NameReserved"));
    })
);

const operator = "did:web:operator.example.invalid";

const hosts = [0, 1, 2].map((index) => `did:web:host-${index}.example.invalid`);

const names = ["alpha", "proj/beta", "gamma", "switchboard"];

const reserved = ["switchboard"];

const seededName = "gamma";

interface Model {
  readonly enrolled: Set<string>;
  readonly bound: Map<
    string,
    { readonly host: string; readonly variant: number }
  >;
}

const emptyModel = (): Model => ({ bound: new Map(), enrolled: new Set() });

interface Real {
  readonly route: (
    caller: string,
    request: XrpcRequest
  ) => Promise<{ readonly status: number; readonly body: string }>;
  readonly mailboxDocument: (
    did: string
  ) => Promise<Defs.DidDocumentValue | undefined>;
}

const errorOf = (body: string) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ error: Schema.String }))
  )(body).error;

const post = (nsid: string, input: XrpcRequest["input"]): XrpcRequest => ({
  input,
  method: "POST",
  nsid,
  params: undefined,
});

const staticPolicyLayer = (
  store: Layer.Layer<IssuerStore>,
  did: string,
  host: string
) =>
  issuerHandlers({
    config: Option.some({ didTemplate, reserved: [] }),
    operators: [],
    staticDids: new Set([did]),
  }).pipe(
    Layer.provide(store),
    Layer.provide(Layer.mock(DocumentRegistry, {})),
    Layer.provide(Layer.mock(NamedCell, {})),
    Layer.provide(Layer.succeed(Caller, { did: host }))
  );

it.effect.prop(
  "registration refuses names resolving to static identities",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* staticRegistration() {
      const did = nameDid(didTemplate, name);
      const host = "did:web:host.example.invalid";
      const db = yield* testStoreFor(host);
      const store = issuerStore(db.sql);

      yield* IssuerStore.use((issuer) =>
        issuer.transaction((tx) => {
          tx.enroll(host);
        })
      ).pipe(Effect.provide(store));

      const response = yield* issuerRoute(
        post(Register.Method.nsid, { document: publicDocument(did, 0), name })
      ).pipe(Effect.provide(staticPolicyLayer(store, did, host)));

      expect(response.status).toBe(403);
      expect(errorOf(response.body)).toBe("StaticIdentity");
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "legacy bindings do not give hosts lifecycle authority over static identities",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* staticLifecycle() {
      const did = nameDid(didTemplate, name);
      const host = "did:web:host.example.invalid";
      const document = publicDocument(did, 0);
      const db = yield* testStoreFor(host);
      const store = issuerStore(db.sql);

      yield* IssuerStore.use((issuer) =>
        issuer.transaction((tx) => {
          tx.bind(
            name,
            { did, fingerprint: fingerprint(document), host },
            document
          );
        })
      ).pipe(Effect.provide(store));

      for (const nsid of [Retire.Method.nsid, Unretire.Method.nsid]) {
        const response = yield* issuerRoute(post(nsid, { name })).pipe(
          Effect.provide(staticPolicyLayer(store, did, host))
        );

        expect(response.status).toBe(403);
        expect(errorOf(response.body)).toBe("Forbidden");
      }
    }).pipe(Effect.scoped)
);

const listFrom = async (
  real: Real,
  cursor?: string
): Promise<readonly ListNames.EntryValue[]> => {
  const response = await real.route(operator, {
    input: undefined,
    method: "GET",
    nsid: ListNames.Method.nsid,
    params: cursor === undefined ? { limit: 2 } : { cursor, limit: 2 },
  });

  expect(response.status).toBe(200);

  const page = Schema.decodeUnknownSync(
    Schema.fromJsonString(ListNames.Output)
  )(response.body);

  return page.cursor === undefined
    ? page.names
    : [...page.names, ...(await listFrom(real, page.cursor))];
};

const checkModel = async (model: Model, real: Real) => {
  const expected = [...model.bound.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, { variant }]) => {
      const did = nameDid(didTemplate, name);

      return { did, document: publicDocument(did, variant), name };
    });

  expect(await listFrom(real)).toEqual(expected);

  expect(
    await Promise.all(
      expected.map(async (entry) => await real.mailboxDocument(entry.did))
    )
  ).toEqual(expected.map((entry) => entry.document));
};

const enroll = (
  caller: string,
  host: string
): fc.AsyncCommand<Model, Real> => ({
  check: () => true,
  run: async (model, real) => {
    const response = await real.route(
      caller,
      post(Enroll.Method.nsid, { document: publicDocument(host, 9) })
    );

    if (caller === operator) {
      expect(response.status).toBe(200);
      model.enrolled.add(host);
    } else {
      expect(errorOf(response.body)).toBe("Forbidden");
    }

    await checkModel(model, real);
  },
  toString: () => `enroll(${caller} -> ${host})`,
});

interface Claim {
  readonly host: string;
  readonly name: string;
  readonly variant: number;
  readonly secret: boolean;
}

const expectedOutcome = (model: Model, claim: Claim) => {
  const existing = model.bound.get(claim.name);

  if (claim.secret) {
    return "InvalidRequest";
  }

  if (!model.enrolled.has(claim.host)) {
    return "Forbidden";
  }

  if (reserved.includes(claim.name)) {
    return "NameReserved";
  }

  if (existing !== undefined) {
    return existing.host === claim.host && existing.variant === claim.variant
      ? "ok"
      : "NameTaken";
  }

  return claim.name === seededName && claim.variant !== 0
    ? "DocumentConflict"
    : "ok";
};

const withSecret = (document: PublicDocument) => ({
  ...document,
  verificationMethod: document.verificationMethod.map((method) => ({
    ...method,
    publicKeyJwk: { ...method.publicKeyJwk, d: "k" },
  })),
});

const register = (claim: Claim): fc.AsyncCommand<Model, Real> => ({
  check: () => true,
  run: async (model, real) => {
    const did = nameDid(didTemplate, claim.name);
    const document = publicDocument(did, claim.variant);
    const expected = expectedOutcome(model, claim);

    const response = await real.route(
      claim.host,
      post(Register.Method.nsid, {
        document: claim.secret ? withSecret(document) : document,
        name: claim.name,
      })
    );

    if (expected === "ok") {
      expect(response.status).toBe(200);
      expect(
        Schema.decodeUnknownSync(Schema.fromJsonString(Register.Output))(
          response.body
        ).did
      ).toBe(did);
      model.bound.set(claim.name, { host: claim.host, variant: claim.variant });
    } else {
      expect(errorOf(response.body)).toBe(expected);
    }

    await checkModel(model, real);
  },
  toString: () => `register(${JSON.stringify(claim)})`,
});

const modelRuntime = Effect.context().pipe(
  Effect.map(
    (context) =>
      async <A, E>(effect: Effect.Effect<A, E>) =>
        // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check AsyncCommand requires a Promise; the owning property uses it.effect.
        await Effect.runPromiseWith(context)(effect)
  )
);

const Index = (size: number) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(size - 1)
  );

const Spec = Schema.Union([
  Schema.Struct({
    host: Index(hosts.length),
    kind: Schema.Literal("enroll"),
    operator: Schema.Boolean,
  }),
  Schema.Struct({
    host: Index(hosts.length),
    kind: Schema.Literal("register"),
    name: Index(names.length),
    secret: Schema.Boolean,
    variant: Index(2),
  }),
]);

const command = (spec: typeof Spec.Type) => {
  const host = hosts[spec.host] ?? operator;

  if (spec.kind === "enroll") {
    return enroll(spec.operator ? operator : host, host);
  }

  return register({
    host,
    name: names[spec.name] ?? "alpha",
    secret: spec.secret,
    variant: spec.variant,
  });
};

it.effect.prop(
  "first enrolled host owns a name; repeats are idempotent and every other claim is refused",
  [Arbitrary.array(Arbitrary.schema(Spec), { maxLength: 30 })],
  ([specs]) =>
    Effect.gen(function* issuerModel() {
      const issuer = yield* testStoreFor("did:web:issuer.example.invalid");
      const mailboxes = new Map<string, Layer.Layer<MailboxStore>>();

      for (const did of [
        ...hosts,
        ...names.map((name) => nameDid(didTemplate, name)),
      ]) {
        mailboxes.set(did, (yield* testStoreFor(did)).layer);
      }

      const missing = Layer.effect(
        MailboxStore,
        Effect.die(new Error("Unknown mailbox"))
      );

      const mailbox = (did: string) =>
        MailboxStore.pipe(Effect.provide(mailboxes.get(did) ?? missing));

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

      const seeded = yield* mailbox(nameDid(didTemplate, seededName));

      const seed = yield* Schema.decodeUnknownEffect(Defs.DidDocument)(
        publicDocument(nameDid(didTemplate, seededName), 0)
      );

      yield* seeded.transaction((tx) => {
        tx.setDocument(seed);
      });

      const handlersFor = (caller: string) =>
        issuerHandlers({
          config: Option.some({ didTemplate, reserved }),
          operators: [operator],
          staticDids: new Set(),
        }).pipe(
          Layer.provide(issuerStore(issuer.sql)),
          Layer.provide(registry),
          Layer.provide(storeRetirements(mailbox, issuerStore(issuer.sql))),
          Layer.provide(Layer.succeed(Caller, { did: caller }))
        );

      const run = yield* modelRuntime;

      const real: Real = {
        mailboxDocument: async (did) =>
          await run(
            mailbox(did).pipe(
              Effect.flatMap((store) =>
                store.transaction((tx) => tx.document())
              )
            )
          ),
        route: async (caller, request) =>
          await run(
            issuerRoute(request).pipe(Effect.provide(handlersFor(caller)))
          ),
      };

      const [first = operator, second = operator] = hosts;

      const claim = (
        host: string,
        name: string,
        variant: number,
        secret = false
      ) => register({ host, name, secret, variant });

      const required = [
        claim(first, "alpha", 0),
        enroll(first, first),
        enroll(operator, first),
        enroll(operator, second),
        claim(first, "alpha", 0, true),
        claim(first, "switchboard", 0),
        claim(first, "alpha", 0),
        claim(first, "alpha", 0),
        claim(first, "alpha", 1),
        claim(second, "alpha", 0),
        claim(second, "gamma", 1),
        claim(second, "gamma", 0),
        claim(second, "proj/beta", 1),
      ];

      yield* Effect.tryPromise({
        catch: (cause) => new TestFailure({ message: String(cause) }),
        try: async () => {
          await fc.asyncModelRun(
            () => ({ model: emptyModel(), real }),
            [...required, ...specs.map(command)]
          );
        },
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 25 }, timeout: 30_000 }
);

it.effect.prop(
  "a cached template DID can manage its own retirement without an issuer binding",
  [Arbitrary.schema(AgentName), Schema.Boolean],
  ([name, configured]) =>
    Effect.gen(function* retireTemplateDid() {
      const did = nameDid(didTemplate, name);

      const db = yield* testStoreFor(did);

      const issuer = issuerStore(db.sql);

      const successor = name === "next" ? "alternate" : "next";

      const successorDid = nameDid(didTemplate, successor);

      const target = yield* testStoreFor(successorDid);

      const document = publicDocument(did, 0);

      yield* IssuerStore.use((store) =>
        store.transaction((tx) => {
          tx.cacheAuthDocument(document);
        })
      ).pipe(Effect.provide(issuer));

      for (const [peerDocument, mailboxLayer] of [
        [document, db.layer],
        [publicDocument(successorDid, 0), target.layer],
      ] as const) {
        const stored = yield* Schema.decodeUnknownEffect(Defs.DidDocument)(
          peerDocument
        );

        yield* MailboxStore.use((mailbox) =>
          mailbox.transaction((tx) => {
            tx.setDocument(stored);
          })
        ).pipe(Effect.provide(mailboxLayer));
      }

      const route = (caller: string, request: XrpcRequest) =>
        issuerRoute(request).pipe(
          Effect.provide(
            issuerHandlers({
              config: Option.some({ didTemplate, reserved: [] }),
              operators: [operator],
              staticDids: new Set(configured ? [did] : []),
            }).pipe(
              Layer.provide(issuer),
              Layer.provide(Layer.mock(DocumentRegistry, {})),
              Layer.provide(
                storeRetirements(
                  (peer) =>
                    MailboxStore.pipe(
                      Effect.provide(peer === did ? db.layer : target.layer)
                    ),
                  issuer
                )
              ),
              Layer.provide(Layer.succeed(Caller, { did: caller }))
            )
          )
        );

      const run = yield* modelRuntime;

      interface RetirementModel {
        state: "live" | "retired" | "repointed";
      }

      const step = (
        caller: string,
        request: XrpcRequest,
        next?: RetirementModel["state"]
      ): fc.AsyncCommand<RetirementModel, typeof route> => ({
        check: () => true,
        run: async (model, handle) => {
          const result = await run(handle(caller, request));

          expect(result.status).toBe(next === undefined ? 403 : 200);

          if (next === undefined) {
            expect(errorOf(result.body)).toBe("Forbidden");
          } else {
            model.state = next;
          }

          const listed = await run(
            handle(operator, {
              input: undefined,
              method: "GET",
              nsid: ListRetired.Method.nsid,
              params: {},
            })
          );

          const { retired } = Schema.decodeUnknownSync(
            Schema.fromJsonString(ListRetired.Output)
          )(listed.body);

          expect(
            retired.map((row) => [row.did, row.name, row.by, row.successor])
          ).toEqual(
            model.state === "live"
              ? []
              : [
                  [
                    did,
                    name,
                    did,
                    model.state === "repointed" ? successor : undefined,
                  ],
                ]
          );
        },
        toString: () => `${request.nsid} as ${caller}`,
      });

      const stranger = "did:web:stranger.example.invalid";

      const retire = post(Retire.Method.nsid, { name });

      const repoint = post(SetSuccessor.Method.nsid, { name, successor });

      const restore = post(Unretire.Method.nsid, { name });

      yield* Effect.tryPromise({
        catch: (cause) => new TestFailure({ message: String(cause) }),
        try: async () => {
          const model: RetirementModel = { state: "live" };

          await fc.asyncModelRun(
            () => ({ model, real: route }),
            [
              step(stranger, retire),
              step(did, retire, "retired"),
              step(did, repoint),
              step(operator, repoint, "repointed"),
              step(stranger, restore),
              step(did, restore, "live"),
            ]
          );
        },
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "an unbound configured or backfilled DID can only be retired by an operator, with a stable tombstone",
  [Schema.Literals(["configured", "backfilled", "both"])],
  ([source]) =>
    Effect.gen(function* retireDirectoryDocument() {
      const name = "cliproxy-owner.muster";
      const successor = "fitness-owner.muster";
      const did = `did:web:${name}.example.invalid`;
      const successorDid = nameDid(didTemplate, successor);
      const db = yield* testStoreFor(did);
      const target = yield* testStoreFor(successorDid);
      const store = issuerStore(db.sql);

      if (source !== "configured") {
        expect(
          yield* backfillDocumentJson(
            JSON.stringify(publicDocument(did, 0)),
            true,
            did
          ).pipe(Effect.provide(store))
        ).toBe("backfilled");
      }

      const successorDocument = yield* Schema.decodeUnknownEffect(
        Defs.DidDocument
      )(publicDocument(successorDid, 0));

      yield* MailboxStore.use((mailbox) =>
        mailbox.transaction((tx) => {
          tx.setDocument(successorDocument);
        })
      ).pipe(Effect.provide(target.layer));

      const route = (caller: string, request: XrpcRequest) =>
        issuerRoute(request).pipe(
          Effect.provide(
            issuerHandlers({
              config: Option.some({ didTemplate, reserved: [] }),
              operators: [operator],
              staticDids: new Set(source === "backfilled" ? [] : [did]),
            }).pipe(
              Layer.provide(store),
              Layer.provide(Layer.mock(DocumentRegistry, {})),
              Layer.provide(
                storeRetirements(
                  (peer) =>
                    MailboxStore.pipe(
                      Effect.provide(peer === did ? db.layer : target.layer)
                    ),
                  store
                )
              ),
              Layer.provide(Layer.succeed(Caller, { did: caller }))
            )
          )
        );

      const retire = (caller: string) =>
        route(caller, {
          input: { name, successor },
          method: "POST",
          nsid: Retire.Method.nsid,
          params: undefined,
        });

      expect((yield* retire(did)).status).toBe(403);

      const setLeaseUntil = (expiresAt: number) =>
        MailboxStore.use((mailbox) =>
          mailbox.transaction((tx) => {
            tx.setLease({ expiresAt, generation: 1, leaseId: "fixture" });
          })
        ).pipe(Effect.provide(db.layer));

      yield* setLeaseUntil(1_900_000_000_000);
      const held = yield* retire(operator);

      expect(held.status).toBe(409);
      expect(held.body).toContain("LeaseLive");

      yield* setLeaseUntil(0);

      const credential = yield* identity(operator);

      const cli = HttpClient.make((request) =>
        Effect.gen(function* retireUsingOperator() {
          expect(request.headers.authorization).toMatch(/^Bearer /u);

          if (!Predicate.isTagged(request.body, "Uint8Array")) {
            return yield* Effect.die("Expected encoded retire request");
          }

          const input = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Json)
          )(new TextDecoder().decode(request.body.body));

          const result = yield* route(operator, {
            input,
            method: "POST",
            nsid: Retire.Method.nsid,
            params: undefined,
          });

          return HttpClientResponse.fromWeb(
            request,
            new Response(result.body, { status: result.status })
          );
        }).pipe(Effect.orDie)
      );

      const fromCli = yield* retireFromCli(
        {
          endpoint: "https://mail.example.invalid",
          operatorSecret: "fixture",
          serviceDid: "did:web:mail.example.invalid",
        },
        name,
        Option.some(successor)
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, cli),
        Effect.provide(
          Layer.mock(SecretStore, {
            lease: () => Effect.succeed(JSON.stringify(credential)),
          })
        )
      );

      const first = yield* retire(operator);
      expect(first.status).toBe(200);
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Retire.Output))(
          first.body
        )
      ).toEqual(fromCli);

      const retired = yield* route(operator, {
        input: undefined,
        method: "GET",
        nsid: ListRetired.Method.nsid,
        params: {},
      });

      const listed = yield* Schema.decodeEffect(
        Schema.fromJsonString(ListRetired.Output)
      )(retired.body);

      expect(listed.retired).toMatchObject([{ did, name, successor }]);

      const resolved = yield* route(operator, {
        input: undefined,
        method: "GET",
        nsid: ResolveRecipient.Method.nsid,
        params: { name },
      });

      expect(resolved.status).toBe(410);
      expect(resolved.body).toContain(successor);

      const repoint = post(SetSuccessor.Method.nsid, { name, successor });

      expect((yield* route(did, repoint)).status).toBe(403);

      const repointed = yield* route(operator, repoint);

      expect(repointed.status).toBe(200);

      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(SetSuccessor.Output))(
          repointed.body
        )
      ).toMatchObject({ did, name, successor });

      const restore = post(Unretire.Method.nsid, { name });

      expect((yield* route(did, restore)).status).toBe(403);

      const restored = yield* route(operator, restore);

      expect(restored.status).toBe(200);

      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Unretire.Output))(
          restored.body
        )
      ).toEqual({ cleared: true, did, name });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "an issued DID never takes the directory-only path, including through its dotted spelling",
  [Arbitrary.schema(AgentName), Schema.Boolean],
  ([leaf, configured]) =>
    Effect.gen(function* issuedName() {
      const name = `fixture/${leaf.split("/").at(-1) ?? ""}`;
      const alias = name.replace("/", ".");
      const did = nameDid(didTemplate, name);
      const { sql } = yield* testStoreFor(did);
      const layer = issuerStore(sql);
      const store = yield* IssuerStore.pipe(Effect.provide(layer));
      const document = publicDocument(did, 0);

      yield* store.transaction((tx) => {
        tx.bind(
          name,
          { did, fingerprint: fingerprint(document), host: operator },
          document
        );
      });

      const retireIssued = (input: string) =>
        issuerRoute({
          input: { name: input },
          method: "POST",
          nsid: Retire.Method.nsid,
          params: undefined,
        });

      const projectedNames = issuerRoute({
        input: undefined,
        method: "GET",
        nsid: ListNames.Method.nsid,
        params: {},
      }).pipe(
        Effect.flatMap(({ body }) =>
          Schema.decodeEffect(Schema.fromJsonString(ListNames.Output))(body)
        )
      );

      yield* Effect.gen(function* verifyClassification() {
        expect((yield* projectedNames).names.map((row) => row.name)).toContain(
          name
        );
        expect((yield* retireIssued(alias)).status).toBe(400);
        expect((yield* retireIssued(name)).status).toBe(200);
        expect(
          (yield* projectedNames).names.map((row) => row.name)
        ).not.toContain(name);
      }).pipe(
        Effect.provide(
          issuerHandlers(
            {
              config: Option.some({ didTemplate, reserved: [] }),
              operators: [operator],
              staticDids: new Set(configured ? [did] : []),
            },
            projectionViews("names")
          ).pipe(
            Layer.provide(layer),
            Layer.provide(Layer.mock(DocumentRegistry, {})),
            Layer.provide(Layer.succeed(Caller, { did: operator })),
            Layer.provide(
              Layer.mock(NamedCell, {
                leftUnread: () => Effect.succeed({ count: 0, from: [] }),
                presence: () => Effect.succeed({ exists: true }),
                retire: (
                  recipient,
                  retirement,
                  holder,
                  _version,
                  _successor,
                  onlyDirectory
                ) => {
                  expect(onlyDirectory).toBe(false);
                  expect(holder).toBe(false);

                  return store.transaction((tx) => {
                    tx.retire({ ...retirement, did: recipient });

                    tx.observe({
                      did: recipient,
                      leaseExpiresAt: 0,
                      leaseGeneration: 0,
                      observedAt: retirement.retiredAt,
                      retirement,
                      version: 1,
                    });

                    return 1;
                  });
                },
              })
            )
          )
        )
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "retired DID metadata picks the newest tombstone regardless of insertion order",
  [Schema.Boolean],
  ([reverse]) =>
    Effect.gen(function* newestRetirement() {
      const did = "did:web:alias.example.invalid";
      const { sql } = yield* testStoreFor(did);
      const store = yield* IssuerStore.pipe(Effect.provide(issuerStore(sql)));

      const older = {
        by: operator,
        did,
        name: "first",
        retiredAt: 1,
        successor: "previous",
      };

      const newer = {
        by: operator,
        did,
        name: "second",
        retiredAt: 2,
        successor: "current",
      };

      const result = yield* store.transaction((tx) => {
        for (const row of reverse ? [newer, older] : [older, newer]) {
          tx.retire(row);
        }

        return tx.retiredDid(did);
      });

      expect(result).toEqual(newer);
    }).pipe(Effect.scoped)
);
