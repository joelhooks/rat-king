// @effect-diagnostics nodeBuiltinImport:off -- The test server must cut the socket after reading a request.
import { createServer } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { open } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as Send from "@rat-king/lexicon/mailbox.send";
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import type { Identity } from "@rat-king/mailbox-client";
import { recipientFor } from "@rat-king/mailbox-client/identity";
import { PayloadJson } from "@rat-king/mailbox-client/payload";
import {
  Arbitrary,
  ConfigProvider,
  Console,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Predicate,
  Result,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { frontDeskCommand } from "../../../../stacks/nest/front-desk-command.ts";
import {
  frontDeskFallbacks,
  frontDeskJournalHealth,
  frontDeskReviewReason,
} from "../../../../stacks/nest/front-desk-journal.ts";
import { DidResolver, staticResolver } from "../../src/auth.ts";
import { Caller } from "../../src/caller.ts";
import { leaseLayer } from "../../src/lease.ts";
import { mailboxHandlers } from "../../src/mailbox.ts";
import { markRetired } from "../../src/retirement.ts";
import { MailboxStore } from "../../src/store.ts";
import { TestFailure } from "../../test/celld.ts";
import { testStoreFor, unleasedSender } from "../../test/helpers.ts";

const signer = "fixture-signer";

const didOf = (name: string) => `did:web:${name}.example.invalid`;

const deskDids = {
  "aih-support-sweep/desk": "did:web:aih-support-sweep.desk.example.invalid",
  "egghead/egghead-desk": "did:web:egghead.egghead-desk.example.invalid",
} as const;

const DeskName = Schema.Literals([
  "aih-support-sweep/desk",
  "egghead/egghead-desk",
]);

type DeskNameValue = typeof DeskName.Type;

const Answer = Schema.Literals([
  "ok",
  "lost",
  "reused-token",
  "down",
  "denied",
  "unlisted-error",
  "signer-refused",
  "retired",
]);

type AnswerValue = typeof Answer.Type;

const DirectoryState = Schema.Literals([
  "listed",
  "unknown",
  "keyless",
  "unreachable",
  "signer-refused",
]);

type DirectoryStateValue = typeof DirectoryState.Type;

interface Answers {
  copy: AnswerValue;
  desk: AnswerValue;
  directory: DirectoryStateValue;
  home: AnswerValue;
}

const reply = (request: HttpClientRequest.HttpClientRequest, body: Response) =>
  HttpClientResponse.fromWeb(request, body);

const refusal = (error: string, status: number) =>
  Response.json({ error }, { status });

const hidden = new Set<DirectoryStateValue>(["unknown", "unreachable"]);

const refusalOf = (error: XrpcFailure) => refusal(error.error, error.status);

const makeFixture = Effect.fn("Test.frontDeskFixture")(function* fixture(
  endpoint: string,
  deskName: DeskNameValue = "aih-support-sweep/desk"
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();

  const sender = yield* identity(didOf("relay"));
  const home = yield* identity(didOf("home"));
  const desk = yield* identity(deskDids[deskName]);
  const copy = yield* identity(didOf("copy"));
  const keyless = yield* identity(didOf("keyless"));

  const peers = [
    ...(yield* Effect.forEach([sender, home, desk, copy], document)),
    { ...(yield* document(keyless)), keyAgreement: [] },
  ];

  yield* fs.writeFileString(`${dir}/${signer}`, JSON.stringify(sender), {
    mode: 0o600,
  });
  yield* fs.writeFileString(`${dir}/peers.json`, JSON.stringify(peers));
  yield* fs.writeFileString(
    `${dir}/pi.json`,
    JSON.stringify({
      didTemplate: didOf("{agent}"),
      documents: [`${dir}/peers.json`],
      endpoint,
      reserved: Object.fromEntries(
        ["copy", "home", "keyless"].map((name) => [name, { did: didOf(name) }])
      ),
      serviceDid: didOf("service"),
      state: dir,
    })
  );

  const mailbox = Effect.fn("Test.mailbox")(function* mailbox(did: string) {
    const { layer } = yield* testStoreFor(did);

    const handlers = mailboxHandlers({
      operators: [],
      resolvers: [],
      staticDocuments: peers,
    }).pipe(
      Layer.provide([
        layer,
        leaseLayer.pipe(Layer.provide(layer)),
        Layer.succeed(Caller, { did: sender.did }),
        staticResolver(peers),
        unleasedSender,
      ])
    );

    return { handlers, store: yield* MailboxStore.pipe(Effect.provide(layer)) };
  });

  const mailboxes = {
    copy: yield* mailbox(copy.did),
    desk: yield* mailbox(desk.did),
    home: yield* mailbox(home.did),
  };

  const answers: Answers = {
    copy: "ok",
    desk: "ok",
    directory: "listed",
    home: "ok",
  };

  const posts: string[] = [];

  const deskDocument = yield* document(desk);

  const lookupDesk = () => {
    if (hidden.has(answers.directory)) {
      return answers.directory === "unreachable"
        ? refusal("MailboxUnavailable", 503)
        : refusal("NotRegistered", 404);
    }

    return Response.json({
      document:
        answers.directory === "keyless"
          ? { ...deskDocument, keyAgreement: [] }
          : deskDocument,
    });
  };

  const lookupReached = yield* Deferred.make<boolean>();

  const lookup = (url: string) => {
    if (url.includes("stalled")) {
      return Deferred.succeed(lookupReached, true).pipe(
        Effect.andThen(Effect.never)
      );
    }

    const did = new URL(url).searchParams.get("did");

    if (
      answers.directory === "signer-refused" &&
      (did === home.did || did === desk.did || did === copy.did)
    ) {
      return Effect.succeed(refusal("NotRegistered", 401));
    }

    if (did === desk.did) {
      return Effect.sync(lookupDesk);
    }

    return Effect.succeed(
      url.includes("flaky")
        ? refusal("MailboxUnavailable", 503)
        : refusal("NotRegistered", 404)
    );
  };

  const client = HttpClient.make((request) =>
    Effect.gen(function* respond() {
      if (!request.url.includes(Send.Method.path)) {
        return reply(request, yield* lookup(request.url));
      }

      if (!Predicate.isTagged(request.body, "Uint8Array")) {
        return yield* Effect.die("Expected JSON body");
      }

      const input = yield* Schema.decodeEffect(
        Schema.fromJsonString(Send.Input)
      )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie);

      const name = (["copy", "desk", "home"] as const).find(
        (known) =>
          ({ copy, desk, home })[known].did === input.envelope.aad.recipientDid
      );

      if (name === undefined) {
        return yield* Effect.die("Unexpected recipient");
      }

      expect(input).toMatchObject({
        wakeReason: name === "copy" ? "cc" : "to",
        woke: name !== "copy",
      });

      const { handlers, store } = mailboxes[name];
      const answer = answers[name];
      posts.push(name);

      if (answer === "down") {
        return reply(request, refusal("MailboxUnavailable", 503));
      }

      if (answer === "denied") {
        return reply(request, refusal("NotRegistered", 404));
      }

      if (answer === "unlisted-error") {
        return reply(request, refusal("Forbidden", 403));
      }

      if (answer === "signer-refused") {
        return reply(request, refusal("NotRegistered", 401));
      }

      if (answer === "retired") {
        yield* store
          .transaction((tx) =>
            markRetired(tx, peers, { by: "fixture", name, retiredAt: 1 }, true)
          )
          .pipe(Effect.orDie);
      }

      const response = yield* MailboxHandlers.use((service) =>
        service.send(input)
      ).pipe(
        Effect.provide(handlers),
        Effect.flatMap(Schema.encodeEffect(Send.Output)),
        Effect.map((output) => Response.json(output)),
        Effect.catchTag("XrpcFailure", (error) =>
          Effect.succeed(refusalOf(error))
        ),
        Effect.orDie
      );

      if (answer === "reused-token") {
        return reply(request, refusal("AuthRequired", 401));
      }

      return reply(
        request,
        answer === "lost" ? refusal("MailboxUnavailable", 503) : response
      );
    })
  );

  const send = Effect.fn("Test.frontDeskSend")(function* send(
    notice: { readonly body?: string; readonly to?: Schema.Json },
    overrides: Readonly<Record<string, string>> = {},
    transport: HttpClient.HttpClient = client
  ) {
    const lines: string[] = [];
    const stderr: string[] = [];

    const input = new TextEncoder().encode(
      JSON.stringify({
        body: "Requested recipient: fixture",
        id: "fixture",
        quiet: false,
        summary: "sample",
        ...notice,
      })
    );

    const result = yield* frontDeskCommand(["--stdin"]).pipe(
      Effect.provide([
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            CREDENTIALS_DIRECTORY: dir,
            RATKING_CONFIG: `${dir}/pi.json`,
            RAT_KING_FRONT_DESK_ALLOW:
              "aih-support-sweep/desk, egghead/egghead-desk,home,keyless,stranger,flaky,stalled,copy,relay",
            RAT_KING_FRONT_DESK_CC: "copy",
            RAT_KING_FRONT_DESK_SIGNER: signer,
            RAT_KING_FRONT_DESK_TO: "home",
            RAT_KING_SECRET_SOURCE: "systemd",
            ...overrides,
          })
        ),
        Stdio.layerTest({ stdin: Stream.succeed(input) }),
      ]),
      Effect.provideService(HttpClient.HttpClient, transport),
      Effect.provideService(Console.Console, {
        ...console,
        error: (line: string) => {
          stderr.push(line);
        },
        log: (line: string) => {
          lines.push(line);
        },
      }),
      Effect.result
    );

    return Result.isSuccess(result)
      ? { line: lines.join("\n"), reason: undefined, stderr }
      : { line: undefined, reason: result.failure.reason, stderr };
  });

  const forgetDesk = fs.remove(`${dir}/directory.json`, { force: true });

  const read = Effect.fn("Test.readMail")(function* read(
    name: "copy" | "desk" | "home",
    owner: typeof Identity.Type
  ) {
    const events = yield* mailboxes[name].store.transaction((tx) =>
      tx.events(0, tx.watermark(), 100)
    );

    const resolver = yield* DidResolver.pipe(
      Effect.provide(staticResolver(peers))
    );

    return yield* Effect.forEach(
      events.filter((event) => "envelope" in event),
      ({ envelope }) =>
        Effect.gen(function* openMail() {
          const opened = yield* open({
            envelope: yield* Schema.decodeUnknownEffect(
              Schema.toType(Defs.EncryptedEnvelope)
            )(envelope),
            recipientDid: owner.did,
            recipientKey: yield* recipientFor(owner),
            recipientKeyId: `${owner.did}#encryption`,
            resolveSigningKey: (did, keyId) =>
              resolver.resolve(did, keyId, "authentication").pipe(Effect.orDie),
          });

          return new TextDecoder().decode(opened.body);
        })
    );
  });

  const mail = Effect.gen(function* mail() {
    const decode = Schema.decodeEffect(PayloadJson);

    return {
      copies: (yield* read("copy", copy)).length,
      desk: yield* Effect.all(
        (yield* read("desk", desk)).map((text) => decode(text))
      ),
      home: yield* Effect.all(
        (yield* read("home", home)).map((text) => decode(text))
      ),
    };
  });

  return {
    answers,
    client,
    deskName,
    dir,
    forgetDesk,
    lookupReached,
    mail,
    posts,
    send,
  };
});

const service = "https://mailbox.example.invalid";

const fixture = makeFixture(service);

type Fixture = Effect.Success<typeof fixture>;

const receipt = Schema.fromJsonString(
  Schema.Struct({
    fallback: Schema.optionalKey(Schema.String),
    messageId: Schema.String,
    ok: Schema.Literal(true),
  })
);

const Pass = Schema.Struct({
  copy: Answer,
  desk: Answer,
  directory: DirectoryState,
  home: Schema.Literals([...Answer.literals, "unresolved"]),
  listed: Schema.Boolean,
});

type PassValue = typeof Pass.Type;

type Place = "copy" | "desk" | "home";

interface Model {
  at: "new" | "desk" | "falling-back" | "home" | "accepted" | "done";
  fallback: string | undefined;
  has: Set<Place>;
  posts: string[];
  receipt: string | undefined;
  retired: Set<Place>;
}

const admits = new Set<AnswerValue>(["ok", "lost", "reused-token"]);

const directoryFallbacks = {
  keyless: frontDeskFallbacks.noEncryptionKey,
  listed: undefined,
  "signer-refused": undefined,
  unknown: frontDeskFallbacks.unknownRecipient,
  unreachable: frontDeskFallbacks.lookup,
} as const;

const confirms = (model: Model, place: Place, answer: AnswerValue) => {
  model.posts.push(place);

  if (answer === "retired") {
    model.retired.add(place);
  }

  if (admits.has(answer) && !model.retired.has(place)) {
    model.has.add(place);
  }

  return (answer === "ok" || answer === "retired") && model.has.has(place);
};

const deskPass = (model: Model, answer: AnswerValue) => {
  const first = model.at === "new";
  const confirmed = confirms(model, "desk", answer);

  const refused =
    (answer === "denied" && first) ||
    ((answer === "ok" || answer === "retired") && !confirmed);

  if (refused) {
    model.at = "falling-back";
    model.fallback = frontDeskFallbacks.refused;
  } else {
    model.at = confirmed ? "accepted" : "desk";
  }
};

const homePass = (model: Model, answer: PassValue["home"]) => {
  if (answer !== "unresolved") {
    model.at = confirms(model, "home", answer) ? "accepted" : "home";
  }
};

const copyPass = (model: Model, answer: AnswerValue) => {
  if (confirms(model, "copy", answer)) {
    model.at = "done";
  }
};

const predict = (model: Model, pass: PassValue) => {
  const signerRefused = pass.listed && pass.directory === "signer-refused";

  if (model.at === "done" || (model.at === "new" && signerRefused)) {
    return;
  }

  const unusable = pass.listed
    ? directoryFallbacks[pass.directory]
    : frontDeskFallbacks.notAllowed;

  if (model.at === "new" && unusable !== undefined) {
    if (pass.home !== "unresolved") {
      model.fallback = unusable;
      homePass(model, pass.home);
    }
  } else if (model.at === "home") {
    homePass(model, pass.home === "unresolved" ? "ok" : pass.home);
  } else if (model.at === "new" || model.at === "desk") {
    deskPass(model, pass.desk);
  }

  if (model.at === "falling-back") {
    homePass(model, pass.home);
  }

  if (model.at === "accepted") {
    copyPass(model, pass.copy);
  }
};

const noted = (fallback: string | undefined) =>
  fallback === undefined
    ? "Requested recipient: fixture"
    : `Requested recipient: fixture\n\nFallback: sent to home. Reason: ${fallback}.`;

const step = (model: Model, real: Fixture, pass: PassValue) =>
  Effect.gen(function* checkPass() {
    yield* real.forgetDesk;
    real.answers.directory = pass.directory;
    real.answers.copy = pass.copy;
    real.answers.desk = pass.desk;
    real.answers.home = pass.home === "unresolved" ? "ok" : pass.home;

    const overrides = new Map<string, string>();

    if (!pass.listed) {
      overrides.set("RAT_KING_FRONT_DESK_ALLOW", "home");
    }

    if (pass.home === "unresolved") {
      overrides.set("RAT_KING_FRONT_DESK_TO", "flaky");
    }

    const { line, reason, stderr } = yield* real.send(
      { to: real.deskName },
      Object.fromEntries(overrides)
    );

    predict(model, pass);

    expect(line !== undefined).toBe(model.at === "done");
    expect(real.posts).toEqual(model.posts);

    if (line === undefined) {
      expect(reason).toBe("Front desk delivery not confirmed");
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toMatch(
        /: (?:recipient lookup failed|send outcome uncertain|signer has no identity) \([A-Za-z]+\)$/u
      );
    }

    const { copies, desk, home } = yield* real.mail;

    expect({ copies, desk: desk.length, home: home.length }).toEqual({
      copies: model.has.has("copy") ? 1 : 0,
      desk: model.has.has("desk") ? 1 : 0,
      home: model.has.has("home") ? 1 : 0,
    });
    expect(model.has.has("desk") && model.has.has("home")).toBe(false);

    for (const [name, letters] of [
      [real.deskName, desk],
      ["home", home],
    ] as const) {
      for (const { body, cc, to } of letters) {
        expect({ body, cc, to }).toEqual({
          body: noted(model.fallback),
          cc: ["copy"],
          to: name,
        });
      }
    }

    if (line !== undefined) {
      model.receipt ??= line;
      expect(line).toBe(model.receipt);
      expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
        model.fallback
      );
    }
  });

const passCommand = (
  pass: PassValue,
  model: Model,
  real: Fixture
): fc.AsyncCommand<Model, Fixture> => {
  const run: (effect: Effect.Effect<void, unknown>) => Promise<void> =
    Effect.runPromise;

  return {
    check: () => true,
    run: run.bind(
      undefined,
      step(model, real, pass).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer)
      )
    ),
    toString: () => JSON.stringify(pass),
  };
};

const checkPasses = (deskName: DeskNameValue, passes: readonly PassValue[]) =>
  Effect.gen(function* runPasses() {
    const real = yield* makeFixture(service, deskName);

    const model: Model = {
      at: "new",
      fallback: undefined,
      has: new Set(),
      posts: [],
      receipt: undefined,
      retired: new Set(),
    };

    const commands = passes.map((pass) => passCommand(pass, model, real));

    const runModel = (fc.asyncModelRun<Model, Fixture, false, Model>).bind(
      undefined,
      () => ({ model, real }),
      commands
    );

    yield* Effect.tryPromise({
      catch: (cause) => new TestFailure({ message: String(cause) }),
      try: runModel,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const usual: PassValue = {
  copy: "ok",
  desk: "ok",
  directory: "listed",
  home: "ok",
  listed: true,
};

const directoryStates = ["unknown", "keyless", "unreachable"] as const;

const scripts: readonly (readonly Partial<PassValue>[])[] = [
  [{}],
  [{ desk: "denied" }],
  [{ desk: "retired" }],
  [{ desk: "unlisted-error" }, { desk: "unlisted-error" }, {}],
  [{ desk: "signer-refused" }, { desk: "signer-refused" }, {}],
  [{ directory: "signer-refused" }, { directory: "signer-refused" }, {}],
  [{ copy: "retired" }, {}, {}],
  [{ copy: "lost" }, { copy: "retired" }],
  [{ desk: "denied", home: "retired" }, {}],
  [{ desk: "lost" }, { desk: "denied" }, { desk: "retired" }],
  [{ desk: "reused-token" }, { desk: "retired" }],
  [{ desk: "down" }, { desk: "denied" }, { desk: "retired" }],
  [{ desk: "denied", home: "unresolved" }, { directory: "unknown" }],
  ...directoryStates.flatMap((directory) => [
    [{ directory }],
    [{ desk: "lost" }, { directory }] as const,
    [{ desk: "down" }, { desk: "down", directory }, { directory }] as const,
    [{ copy: "down" }, { copy: "lost", directory }, { directory }] as const,
  ]),
];

it.live(
  "a refused or retired recipient falls back once, and a resumed send needs no directory",
  () =>
    Effect.all(
      DeskName.literals.flatMap((deskName) =>
        scripts.map((passes) =>
          checkPasses(
            deskName,
            passes.map((pass) => ({ ...usual, ...pass }))
          )
        )
      )
    ),
  { timeout: 30_000 }
);

it.effect.prop(
  "one alert reaches one recipient and one copy once, with one request per send, whatever each pass answers",
  [
    Arbitrary.schema(DeskName),
    Arbitrary.schema(Schema.Array(Pass).check(Schema.isMaxLength(6))),
  ],
  ([deskName, passes]) => checkPasses(deskName, passes),
  { arbitrary: { runs: 100 }, timeout: 60_000 }
);

const sameDesk = { RAT_KING_FRONT_DESK_CC: "aih-support-sweep/desk" };

const oneDesk = { to: "aih-support-sweep/desk" };

it.live(
  "a single recipient survives every journal boundary, including a refused send and a lost receipt",
  () =>
    Effect.forEach(
      [
        ["prepared", "lost", "primary-accepted", "done"],
        [
          "prepared",
          "primary-refused",
          "prepared",
          "lost",
          "primary-accepted",
          "done",
        ],
      ],
      (cuts) =>
        Effect.gen(function* recover() {
          const fs = yield* FileSystem.FileSystem;
          const { answers, mail, posts, send } = yield* fixture;
          const refused = cuts.includes("primary-refused");
          answers.desk = refused ? "retired" : "ok";

          for (const cut of cuts) {
            if (cut === "lost") {
              answers[refused ? "home" : "desk"] = "lost";
              expect((yield* send(oneDesk, sameDesk)).line).toBeUndefined();
              answers[refused ? "home" : "desk"] = "ok";
              continue;
            }

            let reached = false;

            yield* send(oneDesk, sameDesk).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                rename: (from, to) =>
                  fs.rename(from, to).pipe(
                    Effect.tap(() =>
                      Effect.gen(function* afterWrite() {
                        if (
                          !to.includes("/front-desk-send/") ||
                          !to.endsWith(".json")
                        ) {
                          return yield* Effect.void;
                        }

                        const { step: saved } = yield* Schema.decodeEffect(
                          Schema.fromJsonString(
                            Schema.Struct({ step: Schema.String })
                          )
                        )(yield* fs.readFileString(to)).pipe(Effect.orDie);

                        if (saved === cut) {
                          reached = true;

                          return yield* Effect.interrupt;
                        }

                        return yield* Effect.void;
                      })
                    )
                  ),
              }),
              Effect.forkScoped,
              Effect.flatMap(Fiber.await)
            );
            expect(reached).toBe(true);
          }

          const { line = "missing" } = yield* send(oneDesk, sameDesk);
          expect((yield* send(oneDesk, sameDesk)).line).toBe(line);
          expect(posts).toEqual(
            refused ? ["desk", "home", "home"] : ["desk", "desk"]
          );

          const fallback = refused ? frontDeskFallbacks.refused : undefined;

          expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
            fallback
          );

          const letter = {
            body: noted(fallback),
            cc: [],
            to: refused ? "home" : oneDesk.to,
          };

          expect(yield* mail).toMatchObject({
            copies: 0,
            desk: refused ? [] : [letter],
            home: refused ? [letter] : [],
          });
        }).pipe(Effect.scoped)
    ).pipe(Effect.provide(NodeServices.layer))
);

it.live("an unavailable sole desk falls back without requiring its copy", () =>
  Effect.forEach(
    [
      { fallback: frontDeskFallbacks.unknownRecipient, to: "stranger" },
      { fallback: frontDeskFallbacks.noEncryptionKey, to: "keyless" },
      { fallback: frontDeskFallbacks.lookup, to: "flaky" },
    ],
    ({ to, fallback }) =>
      Effect.gen(function* missingDesk() {
        const { mail, send } = yield* fixture;

        const { line = "missing" } = yield* send(
          { to },
          { RAT_KING_FRONT_DESK_CC: to }
        );

        expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
          fallback
        );
        expect(yield* mail).toMatchObject({
          copies: 0,
          desk: [],
          home: [{ body: noted(fallback), cc: [], to: "home" }],
        });
      }).pipe(Effect.scoped)
  ).pipe(Effect.provide(NodeServices.layer))
);

it.live(
  "a signer with no identity is named and sends nothing, with or without a copy",
  () =>
    Effect.gen(function* unregistered() {
      const { answers, posts, send } = yield* fixture;

      answers.directory = "signer-refused";

      for (const overrides of [
        sameDesk,
        { RAT_KING_FRONT_DESK_TO: "stranger" },
      ]) {
        expect((yield* send(oneDesk, overrides)).stderr).toEqual([
          "Front desk delivery not confirmed: signer has no identity (NotRegistered)",
        ]);
      }

      expect(posts).toEqual([]);

      answers.directory = "listed";
      yield* send(oneDesk, sameDesk);
      expect(posts).toEqual(["desk"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const recipients: readonly {
  readonly fallback?: string;
  readonly overrides?: Readonly<Record<string, string>>;
  readonly recipient: { readonly to?: Schema.Json };
}[] = [
  { recipient: { to: "home" } },
  { recipient: {} },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: "unlisted" } },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: "" } },
  {
    fallback: frontDeskFallbacks.notAllowed,
    recipient: { to: ["aih-support-sweep/desk"] },
  },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: null } },
  {
    fallback: frontDeskFallbacks.notAllowed,
    recipient: { to: "egghead.egghead-desk" },
  },
  {
    fallback: frontDeskFallbacks.notAllowed,
    overrides: { RAT_KING_FRONT_DESK_ALLOW: "egghead/egghead-desk" },
    recipient: { to: "aih-support-sweep/desk" },
  },
  {
    fallback: frontDeskFallbacks.notAllowed,
    overrides: { RAT_KING_FRONT_DESK_ALLOW: "Not A Name" },
    recipient: { to: "Not A Name" },
  },
  {
    fallback: frontDeskFallbacks.unknownRecipient,
    recipient: { to: "stranger" },
  },
  { fallback: frontDeskFallbacks.lookup, recipient: { to: "flaky" } },
  {
    fallback: frontDeskFallbacks.noEncryptionKey,
    recipient: { to: "keyless" },
  },
  {
    fallback: frontDeskFallbacks.notAllowed,
    overrides: { RAT_KING_FRONT_DESK_ALLOW: "home" },
    recipient: { to: "copy" },
  },
  { fallback: frontDeskFallbacks.unusable, recipient: { to: "relay" } },
];

it.live(
  "every recipient that cannot be used reaches the default one with its reason",
  () =>
    Effect.all(
      recipients.map(({ fallback, overrides, recipient }) =>
        Effect.gen(function* check() {
          const { mail, send } = yield* fixture;
          const { line = "undelivered" } = yield* send(recipient, overrides);
          const { copies, desk, home } = yield* mail;

          expect({
            bodies: home.map(({ body }) => body),
            copies,
            desk: desk.length,
            fallback: (yield* Schema.decodeEffect(receipt)(line)).fallback,
          }).toEqual({
            bodies: [noted(fallback)],
            copies: 1,
            desk: 0,
            fallback,
          });
        }).pipe(Effect.scoped)
      )
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.effect(
  "a stalled recipient lookup leaves time to reach the default recipient",
  () =>
    Effect.gen(function* check() {
      const { lookupReached, mail, send } = yield* fixture;
      const child = yield* send({ to: "stalled" }).pipe(Effect.forkScoped);

      yield* Deferred.await(lookupReached);
      yield* TestClock.adjust("4 seconds");

      const { line = "undelivered" } = yield* Fiber.join(child);

      expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
        frontDeskFallbacks.lookup
      );
      expect((yield* mail).home).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("a slow copy lookup is named as the copy and changes no route", () =>
  Effect.gen(function* check() {
    const { lookupReached, posts, send } = yield* fixture;

    const child = yield* send(
      { to: "aih-support-sweep/desk" },
      { RAT_KING_FRONT_DESK_CC: "stalled" }
    ).pipe(Effect.forkScoped);

    yield* Deferred.await(lookupReached);
    yield* TestClock.adjust("10 seconds");

    expect((yield* Fiber.join(child)).stderr).toEqual([
      "Front desk delivery not confirmed: copy lookup failed (Uncertain)",
    ]);

    yield* send({ to: "aih-support-sweep/desk" });
    expect(posts).toEqual(["desk", "copy"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const BODY_MAX = 24_576;

const fullBodies = [
  "🐀".repeat(BODY_MAX / 2),
  `x${"🐀".repeat(BODY_MAX / 2 - 1)}`,
  '"'.repeat(BODY_MAX),
  "\u0001".repeat(10_800),
  "✓".repeat(21_700),
];

it.live(
  "the largest accepted bodies still deliver with their fallback note inside the body limit",
  () =>
    Effect.all(
      fullBodies.map((body) =>
        Effect.gen(function* check() {
          const { mail, send } = yield* fixture;
          const { line } = yield* send({ body, to: "unlisted" });
          const { copies, home } = yield* mail;
          const delivered = home[0]?.body ?? "";

          const [text = "", note] = delivered.split(
            /(?:\n\[trimmed\])?\n\nFallback: /u
          );

          expect(line).toBeDefined();
          expect(copies).toBe(1);
          expect(note).toBe(
            `sent to home. Reason: ${frontDeskFallbacks.notAllowed}.`
          );
          expect(delivered.length).toBeLessThanOrEqual(BODY_MAX);
          expect(delivered).not.toMatch(/\p{Surrogate}/u);
          expect(body.startsWith(text)).toBe(true);
          expect(delivered.includes("\n[trimmed]\n\nFallback: ")).toBe(
            text !== body
          );
          expect(text.length).toBeGreaterThan(
            Math.min(body.length, BODY_MAX - 100) - 1
          );
        }).pipe(Effect.scoped)
      )
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live(
  "a refused step counts in health and is held for review when the journal key is lost",
  () =>
    Effect.gen(function* check() {
      const { answers, dir, posts, send } = yield* fixture;
      const fs = yield* FileSystem.FileSystem;

      answers.desk = "denied";
      yield* send(
        { to: "aih-support-sweep/desk" },
        { RAT_KING_FRONT_DESK_TO: "flaky" }
      );
      expect(posts).toEqual(["desk"]);
      expect(yield* frontDeskJournalHealth(dir)).toMatchObject({
        keyLossReview: false,
        rows: 1,
        status: "ok",
      });

      expect((yield* send({ body: "changed", to: "desk" })).reason).toBe(
        frontDeskReviewReason
      );

      yield* fs.remove(`${dir}/front-desk-send/.journal-key`);
      expect((yield* send({ to: "aih-support-sweep/desk" })).reason).toBe(
        frontDeskReviewReason
      );
      expect(posts).toEqual(["desk"]);
      expect(yield* frontDeskJournalHealth(dir)).toMatchObject({
        keyLossReview: true,
        rows: 1,
        status: "warn",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "a send this command refuses to post is held, because an earlier post may have arrived",
  () =>
    Effect.gen(function* check() {
      const { answers, dir, mail, posts, send } = yield* fixture;
      const fs = yield* FileSystem.FileSystem;

      answers.desk = "lost";
      yield* send({ to: "aih-support-sweep/desk" });

      const other = yield* identity(didOf("other"));
      yield* fs.writeFileString(`${dir}/${signer}`, JSON.stringify(other));

      expect((yield* send({ to: "aih-support-sweep/desk" })).stderr).toEqual([
        "Front desk delivery not confirmed: send outcome uncertain (NotAttempted)",
      ]);
      expect(posts).toEqual(["desk"]);

      const { desk, home } = yield* mail;
      expect({ desk: desk.length, home: home.length }).toEqual({
        desk: 1,
        home: 0,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const pendingRows: readonly {
  readonly desk: AnswerValue;
  readonly fallback?: string;
  readonly later: Readonly<Record<string, string>>;
  readonly now: Readonly<Record<string, string>>;
  readonly posts: readonly string[];
}[] = [
  {
    desk: "down",
    later: {
      RAT_KING_FRONT_DESK_CC: "stranger",
      RAT_KING_FRONT_DESK_TO: "stranger",
    },
    now: {},
    posts: ["desk", "desk", "copy"],
  },
  {
    desk: "denied",
    fallback: frontDeskFallbacks.refused,
    later: {},
    now: { RAT_KING_FRONT_DESK_TO: "flaky" },
    posts: ["desk", "home", "copy"],
  },
  {
    desk: "ok",
    later: {
      RAT_KING_FRONT_DESK_CC: "stranger",
      RAT_KING_FRONT_DESK_TO: "stranger",
    },
    now: {},
    posts: ["desk", "copy"],
  },
];

it.live(
  "an allowlist or recipient change leaves a started alert with its stored recipients and off review",
  () =>
    Effect.all(
      pendingRows.flatMap(({ desk, fallback, later, now, posts: expected }) =>
        [{}, { to: "home" }, { to: "egghead/egghead-desk" }].map((edited) =>
          Effect.gen(function* check() {
            const { answers, mail, posts, send } = yield* fixture;

            answers.desk = desk;
            yield* send({ to: "aih-support-sweep/desk" }, now);
            answers.desk = "ok";

            const { line = "undelivered", reason } = yield* send(edited, {
              RAT_KING_FRONT_DESK_ALLOW: "stranger",
              ...later,
            });

            expect(reason).toBeUndefined();
            expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
              fallback
            );
            expect(posts).toEqual(expected);

            const { copies, desk: deskMail, home } = yield* mail;

            expect(copies).toBe(1);
            expect(
              [...deskMail, ...home].map(({ cc, to }) => ({ cc, to }))
            ).toEqual([
              {
                cc: ["copy"],
                to: fallback === undefined ? "aih-support-sweep/desk" : "home",
              },
            ]);
          }).pipe(Effect.scoped)
        )
      )
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.effect(
  "running out of time after a refused send resumes as a fallback, never at the desk",
  () =>
    Effect.gen(function* check() {
      const { answers, lookupReached, mail, posts, send } = yield* fixture;

      answers.desk = "denied";

      const child = yield* send(
        { to: "aih-support-sweep/desk" },
        { RAT_KING_FRONT_DESK_TO: "stalled" }
      ).pipe(Effect.forkScoped);

      yield* Deferred.await(lookupReached);
      yield* TestClock.adjust("12 seconds");

      expect((yield* Fiber.join(child)).line).toBeUndefined();
      expect(posts).toEqual(["desk"]);

      answers.desk = "ok";

      const { line = "undelivered" } = yield* send({
        to: "aih-support-sweep/desk",
      });

      expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
        frontDeskFallbacks.refused
      );
      expect(posts).toEqual(["desk", "home", "copy"]);

      const { desk, home } = yield* mail;
      expect({ desk: desk.length, home: home.length }).toEqual({
        desk: 0,
        home: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const cutOff = "cut off";

const wireServer = Effect.fn("Test.wireServer")(function* wireServer(
  answer: typeof cutOff | number
) {
  const paths: string[] = [];

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createServer((request, response) => {
        paths.push(request.url ?? "");
        request.resume();
        request.on("end", () => {
          if (answer === cutOff) {
            request.socket.destroy();
          } else {
            response.writeHead(answer, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "NotRegistered" }));
          }
        });
      })
    ),
    (listener) =>
      Effect.sync(() => {
        listener.closeAllConnections();
        listener.close();
      })
  );

  const bound = yield* Effect.callback<ReturnType<typeof server.address>>(
    (resume) => {
      server.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(server.address()));
      });
    }
  );

  const address = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ port: Schema.Int })
  )(bound);

  return { endpoint: `http://127.0.0.1:${address.port}`, paths };
});

it.live(
  "the shipped HTTP client puts each send on the wire once, even when the socket is cut after the request",
  () =>
    Effect.gen(function* check() {
      const wire = yield* HttpClient.HttpClient;

      const sendsOnWire = (mailbox: HttpClient.HttpClient) =>
        HttpClient.make((request) =>
          (request.url.includes(Send.Method.path) ? wire : mailbox).execute(
            request
          )
        );

      const cut = yield* wireServer(cutOff);
      const held = yield* makeFixture(cut.endpoint);
      yield* held.send(
        { to: "aih-support-sweep/desk" },
        {},
        sendsOnWire(held.client)
      );
      expect(cut.paths).toEqual([Send.Method.path]);
      yield* held.send(
        { to: "aih-support-sweep/desk" },
        {},
        sendsOnWire(held.client)
      );
      expect(cut.paths).toHaveLength(2);

      const refusing = yield* wireServer(404);
      const refused = yield* makeFixture(refusing.endpoint);
      yield* refused.send(
        { to: "aih-support-sweep/desk" },
        {},
        sendsOnWire(refused.client)
      );
      expect(refusing.paths).toEqual([Send.Method.path, Send.Method.path]);
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    )
);
