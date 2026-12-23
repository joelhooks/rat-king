import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import { Settings } from "@rat-king/ratking-client/config";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import {
  Console,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { identity } from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, ENDPOINT, TESTER } from "./fixture.ts";

const HOST = "invented-host-identity";

const RESERVED = "did:web:desk.example.invalid";

const CONFIGURED = "did:web:known.agents.example.invalid";

const Claims = Schema.fromJsonString(Schema.Struct({ iss: Schema.String }));

const issuerOf = (token: string) =>
  Schema.decodeUnknownEffect(Claims)(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString()
  ).pipe(Effect.map(({ iss }) => iss));

interface Answer {
  readonly body: Schema.Json;
  readonly status: number;
}

const run = Effect.fn("StandingCliTest.run")(function* run(
  name: string,
  answer: (did: string) => Effect.Effect<Answer>,
  options: {
    readonly keys?: typeof SecretStore.Service;
    readonly serviceIssuer?: boolean;
  } = {}
) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const documents = `${state}/documents.json`;
  const host = yield* identity("did:web:host.example.invalid");
  const calls: { readonly signer: string; readonly url: URL }[] = [];

  yield* fs.writeFileString(
    documents,
    JSON.stringify([
      {
        authentication: [],
        id: CONFIGURED,
        keyAgreement: [],
        verificationMethod: [],
      },
    ])
  );

  const http = HttpClient.make((request) =>
    Effect.gen(function* respond() {
      const url = new URL(request.url);

      calls.push({
        signer: yield* issuerOf(request.headers.authorization ?? ""),
        url,
      });

      const { body, status } = yield* answer(url.searchParams.get("did") ?? "");

      return HttpClientResponse.fromWeb(
        request,
        Response.json(body, { status })
      );
    }).pipe(Effect.orDie)
  );

  const overrides = {
    documents: [documents],
    reserved: { desk: { aliases: ["front-desk"], did: RESERVED } },
    secrets: new Map([[HOST, JSON.stringify(host)]]),
  };

  if (options.keys !== undefined) {
    Object.assign(overrides, { secretStore: options.keys });
  }

  const base = harness(state, http, [], overrides);

  const issuer =
    options.serviceIssuer === false
      ? Option.none()
      : Option.some({ endpoint: ENDPOINT, host: HOST });

  const settings = Layer.effect(
    Settings,
    Settings.use((current) => Effect.succeed({ ...current, issuer }))
  ).pipe(Layer.provide(base));

  const out = captured();
  const previous = process.exitCode;
  process.exitCode = undefined;

  yield* runRatking(["standing", name, "--json"]).pipe(
    Effect.provideService(Console.Console, out.console),
    Effect.provideService(Wiring, Layer.merge(base, settings))
  );

  const code = process.exitCode ?? 0;
  process.exitCode = previous;

  return {
    calls,
    code,
    printed: yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
      out.stdout.join("")
    ),
    signer: host.did,
  };
});

const names = {
  desk: { did: RESERVED, name: "desk", resolved: "reserved" },
  "front-desk": { did: RESERVED, name: "desk", resolved: "reserved" },
  known: { did: CONFIGURED, name: "known", resolved: "configured" },
  tester: { did: TESTER, name: "tester", resolved: "template" },
} as const;

it.effect.prop(
  "standing --json prints the name, the DID it asked about, how it resolved it, status and observedAt from one host-signed getStanding request, and needs no Rat King name of its own",
  {
    asked: Schema.Literals(["tester", "desk", "front-desk", "known"]),
    observedAt: Schema.NullOr(Schema.Literal("2026-12-23T17:00:00.000Z")),
    status: Schema.Literals(["live", "idle", "retired", "unknown", "notFound"]),
  },
  ({ asked, observedAt, status }) =>
    Effect.gen(function* answers() {
      const { calls, code, printed, signer } = yield* run(asked, (did) =>
        Effect.succeed({
          body:
            observedAt === null ? { did, status } : { did, observedAt, status },
          status: 200,
        })
      );

      expect(printed).toEqual({
        ...names[asked],
        command: "standing",
        observedAt,
        ok: true,
        status,
      });
      expect(code).toBe(0);
      expect(
        calls.map((call) => [
          call.signer,
          call.url.pathname,
          call.url.searchParams.get("did"),
        ])
      ).toEqual([
        [signer, `/xrpc/${GetStanding.Method.nsid}`, names[asked].did],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);

const expectUnavailable = (
  result: {
    readonly code: number | string;
    readonly printed: Schema.Json;
  },
  code: number
) => {
  expect(result.printed).toMatchObject({
    command: "standing",
    error: { tag: "StandingUnavailable" },
    ok: false,
  });
  expect(result.printed).not.toHaveProperty("status");
  expect(result.code).toBe(code);
};

const answers = {
  busy: { body: { error: "RateLimited" }, status: 429 },
  down: { body: { error: "MailboxUnavailable" }, status: 503 },
  malformed: { body: { did: TESTER, status: "awake" }, status: 200 },
  "older-server": { body: { error: "InvalidRequest" }, status: 404 },
  unenrolled: { body: { error: "NotRegistered" }, status: 401 },
  "wrong-did": { body: { did: RESERVED, status: "live" }, status: 200 },
} as const;

interface Fault {
  readonly answer?: keyof typeof answers;
  readonly code: number;
  readonly name?: string;
  readonly serviceIssuer?: boolean;
}

const faults: readonly Fault[] = [
  { answer: "busy", code: 2 },
  { answer: "down", code: 2 },
  { answer: "malformed", code: 3 },
  { answer: "older-server", code: 3 },
  { answer: "unenrolled", code: 3 },
  { answer: "wrong-did", code: 3 },
  { code: 3, name: "Not A Name" },
  { code: 3, serviceIssuer: false },
];

it.effect(
  "every refusal is a failure without a status, never an unknown: exit 3 when a retry alone cannot help, exit 2 when it can",
  () =>
    Effect.forEach(
      faults,
      (fault) =>
        Effect.gen(function* refuses() {
          const result = yield* run(
            fault.name ?? "tester",
            () => Effect.succeed(answers[fault.answer ?? "down"]),
            { serviceIssuer: fault.serviceIssuer ?? true }
          );

          expectUnavailable(result, fault.code);
          expect(result.calls).toHaveLength(fault.answer === undefined ? 0 : 1);
        }).pipe(Effect.scoped),
      { discard: true }
    ).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "a silent issuer or key store fails standing at ten seconds, not before",
  () =>
    Effect.forEach(
      ["issuer", "keys"],
      (silent) =>
        Effect.gen(function* deadline() {
          const reached = yield* Deferred.make<string>();

          const hang = Deferred.succeed(reached, silent).pipe(
            Effect.andThen(Effect.never)
          );

          const keys = SecretStore.of({
            add: () => hang,
            exists: () => hang,
            lease: () => hang,
          });

          const fiber = yield* run(
            "tester",
            () => hang,
            silent === "keys" ? { keys } : {}
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(reached);
          yield* TestClock.adjust("9999 millis");
          expect(fiber.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 millis");
          expectUnavailable(yield* Fiber.join(fiber), 2);
        }).pipe(Effect.scoped),
      { discard: true }
    ).pipe(Effect.provide(NodeServices.layer))
);
