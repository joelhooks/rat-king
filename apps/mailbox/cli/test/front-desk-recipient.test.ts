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
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { frontDeskCommand } from "../../../../stacks/nest/front-desk-command.ts";
import { frontDeskFallbacks } from "../../../../stacks/nest/front-desk-journal.ts";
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

const Answer = Schema.Literals(["ok", "lost", "down", "denied", "retired"]);

type AnswerValue = typeof Answer.Type;

interface Answers {
  desk: AnswerValue;
  home: AnswerValue;
}

const reply = (request: HttpClientRequest.HttpClientRequest, body: Response) =>
  HttpClientResponse.fromWeb(request, body);

const refusal = (error: string, status: number) =>
  Response.json({ error }, { status });

const refusalOf = (error: XrpcFailure) => refusal(error.error, error.status);

const fixture = Effect.gen(function* fixture() {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();

  const sender = yield* identity(didOf("relay"));
  const home = yield* identity(didOf("home"));
  const desk = yield* identity(didOf("desk"));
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
      endpoint: "https://mailbox.example.invalid",
      reserved: Object.fromEntries(
        ["copy", "desk", "home", "keyless"].map((name) => [
          name,
          { did: didOf(name) },
        ])
      ),
      serviceDid: didOf("service"),
      state: dir,
    })
  );

  const mailbox = Effect.fn("Test.mailbox")(function* mailbox(name: string) {
    const { layer } = yield* testStoreFor(didOf(name));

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
    copy: yield* mailbox("copy"),
    desk: yield* mailbox("desk"),
    home: yield* mailbox("home"),
  };

  const answers: Answers = { desk: "ok", home: "ok" };

  const lookupReached = yield* Deferred.make<boolean>();

  const lookup = (url: string) => {
    if (url.includes("stalled")) {
      return Deferred.succeed(lookupReached, true).pipe(
        Effect.andThen(Effect.never)
      );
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
        return reply(request, yield* lookup(decodeURIComponent(request.url)));
      }

      if (!Predicate.isTagged(request.body, "Uint8Array")) {
        return yield* Effect.die("Expected JSON body");
      }

      const input = yield* Schema.decodeEffect(
        Schema.fromJsonString(Send.Input)
      )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie);

      const name = (["copy", "desk", "home"] as const).find(
        (known) => didOf(known) === input.envelope.aad.recipientDid
      );

      if (name === undefined) {
        return yield* Effect.die("Unexpected recipient");
      }

      const { handlers, store } = mailboxes[name];
      const answer = name === "copy" ? "ok" : answers[name];

      if (answer === "down") {
        return reply(request, refusal("MailboxUnavailable", 503));
      }

      if (answer === "denied") {
        return reply(request, refusal("AuthRequired", 401));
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

      return reply(
        request,
        answer === "lost" ? refusal("MailboxUnavailable", 503) : response
      );
    })
  );

  const send = Effect.fn("Test.frontDeskSend")(function* send(
    recipient: { readonly to?: Schema.Json },
    overrides: Readonly<Record<string, string>> = {}
  ) {
    const lines: string[] = [];

    const input = new TextEncoder().encode(
      JSON.stringify({
        body: "Requested recipient: fixture",
        id: "fixture",
        quiet: false,
        summary: "sample",
        ...recipient,
      })
    );

    const result = yield* frontDeskCommand(["--stdin"]).pipe(
      Effect.provide([
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            CREDENTIALS_DIRECTORY: dir,
            RATKING_CONFIG: `${dir}/pi.json`,
            RAT_KING_FRONT_DESK_ALLOW:
              "desk, home,keyless,stranger,flaky,stalled,copy,relay",
            RAT_KING_FRONT_DESK_CC: "copy",
            RAT_KING_FRONT_DESK_SIGNER: signer,
            RAT_KING_FRONT_DESK_TO: "home",
            RAT_KING_SECRET_SOURCE: "systemd",
            ...overrides,
          })
        ),
        Stdio.layerTest({ stdin: Stream.succeed(input) }),
      ]),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(Console.Console, {
        ...console,
        error: () => {},
        log: (line: string) => {
          lines.push(line);
        },
      }),
      Effect.result
    );

    return Result.isSuccess(result) ? lines.join("\n") : undefined;
  });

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

  return { answers, lookupReached, mail, send };
});

type Fixture = Effect.Success<typeof fixture>;

const receipt = Schema.fromJsonString(
  Schema.Struct({
    fallback: Schema.optionalKey(Schema.String),
    messageId: Schema.String,
    ok: Schema.Literal(true),
  })
);

const Pass = Schema.Struct({
  desk: Answer,
  home: Schema.Literals(["ok", "lost", "down", "denied", "unresolved"]),
  listed: Schema.Boolean,
});

type PassValue = typeof Pass.Type;

interface Model {
  at: "new" | "desk" | "falling-back" | "home" | "done";
  deskHas: boolean;
  deskRetired: boolean;
  fallback: string | undefined;
  homeHas: boolean;
  receipt: string | undefined;
}

const deskPass = (model: Model, answer: AnswerValue) => {
  const first = model.at === "new";
  model.at = "desk";

  if (answer === "denied" && first) {
    model.at = "falling-back";
    model.fallback = frontDeskFallbacks.refused;
  }

  if (answer === "down" || answer === "denied") {
    return;
  }

  model.deskRetired ||= answer === "retired";

  if (!model.deskRetired) {
    model.deskHas = true;
  }

  if (answer === "lost") {
    return;
  }

  if (model.deskHas) {
    model.at = "done";
  } else {
    model.at = "falling-back";
    model.fallback = frontDeskFallbacks.refused;
  }
};

const homePass = (model: Model, answer: PassValue["home"]) => {
  if (answer === "unresolved") {
    return;
  }

  model.at = "home";
  model.homeHas ||= answer === "ok" || answer === "lost";

  if (answer === "ok") {
    model.at = "done";
  }
};

const predict = (model: Model, pass: PassValue) => {
  if (model.at === "done") {
    return;
  }

  if (model.at === "new" && !pass.listed) {
    if (pass.home !== "unresolved") {
      model.fallback = frontDeskFallbacks.notAllowed;
      homePass(model, pass.home);
    }

    return;
  }

  if (model.at === "new" || model.at === "desk") {
    deskPass(model, pass.desk);
  }

  if (model.at === "falling-back" || model.at === "home") {
    homePass(model, pass.home);
  }
};

const noted = (fallback: string | undefined) =>
  fallback === undefined
    ? "Requested recipient: fixture"
    : `Requested recipient: fixture\n\nFallback: sent to home. Reason: ${fallback}.`;

const step = (model: Model, real: Fixture, pass: PassValue) =>
  Effect.gen(function* checkPass() {
    real.answers.desk = pass.desk;
    real.answers.home = pass.home === "unresolved" ? "ok" : pass.home;

    const overrides = new Map<string, string>();

    if (!pass.listed) {
      overrides.set("RAT_KING_FRONT_DESK_ALLOW", "home");
    }

    if (pass.home === "unresolved") {
      overrides.set("RAT_KING_FRONT_DESK_TO", "flaky");
    }

    const line = yield* real.send(
      { to: "desk" },
      Object.fromEntries(overrides)
    );

    predict(model, pass);

    expect(line !== undefined).toBe(model.at === "done");

    const { copies, desk, home } = yield* real.mail;

    expect({ copies, desk: desk.length, home: home.length }).toEqual({
      copies: model.at === "done" ? 1 : 0,
      desk: model.deskHas ? 1 : 0,
      home: model.homeHas ? 1 : 0,
    });
    expect(model.deskHas && model.homeHas).toBe(false);

    for (const { body, cc } of [...desk, ...home]) {
      expect({ body, cc }).toEqual({
        body: noted(model.fallback),
        cc: ["copy"],
      });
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

const checkPasses = (passes: readonly PassValue[]) =>
  Effect.gen(function* runPasses() {
    const real = yield* fixture;

    const model: Model = {
      at: "new",
      deskHas: false,
      deskRetired: false,
      fallback: undefined,
      homeHas: false,
      receipt: undefined,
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

const scripts: readonly (readonly AnswerValue[])[] = [
  ["denied"],
  ["retired"],
  ["lost", "denied", "retired"],
  ["down", "denied", "retired"],
  ["down", "ok"],
];

it.live(
  "a refused or retired recipient falls back once, and an uncertain send never does",
  () =>
    Effect.all(
      scripts.map((desk) =>
        checkPasses(
          desk.map((answer) => ({ desk: answer, home: "ok", listed: true }))
        )
      )
    ),
  { timeout: 30_000 }
);

it.effect.prop(
  "one alert reaches one recipient once across refusals, lost replies, retirement and allowlist changes",
  [Arbitrary.schema(Schema.Array(Pass).check(Schema.isMaxLength(6)))],
  ([passes]) => checkPasses(passes),
  { arbitrary: { runs: 60 }, timeout: 60_000 }
);

const recipients: readonly {
  readonly fallback?: string;
  readonly overrides?: Readonly<Record<string, string>>;
  readonly recipient: { readonly to?: Schema.Json };
}[] = [
  { recipient: { to: "home" } },
  { fallback: frontDeskFallbacks.notPassed, recipient: {} },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: "unlisted" } },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: "" } },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: ["desk"] } },
  { fallback: frontDeskFallbacks.notAllowed, recipient: { to: null } },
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
  { fallback: frontDeskFallbacks.unusable, recipient: { to: "copy" } },
  { fallback: frontDeskFallbacks.unusable, recipient: { to: "relay" } },
];

it.live(
  "every recipient that cannot be used reaches the default one with its reason",
  () =>
    Effect.all(
      recipients.map(({ fallback, overrides, recipient }) =>
        Effect.gen(function* check() {
          const { mail, send } = yield* fixture;
          const line = (yield* send(recipient, overrides)) ?? "undelivered";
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

      const line = (yield* Fiber.join(child)) ?? "undelivered";

      expect((yield* Schema.decodeEffect(receipt)(line)).fallback).toBe(
        frontDeskFallbacks.lookup
      );
      expect((yield* mail).home).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
