import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import { Settings } from "@rat-king/ratking-client/config";
import { Console, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { identity } from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, ENDPOINT, TESTER } from "./fixture.ts";

const HOST = "invented-host-identity";

const RESERVED = "did:web:desk.example.invalid";

const Claims = Schema.fromJsonString(Schema.Struct({ iss: Schema.String }));

const issuerOf = (token: string) =>
  Schema.decodeUnknownEffect(Claims)(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString()
  ).pipe(Effect.map(({ iss }) => iss));

const run = Effect.fn("StandingCliTest.run")(function* run(
  name: string,
  answer: (did: string) => {
    readonly body: Schema.Json;
    readonly status: number;
  }
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* identity("did:web:host.example.invalid");
  const calls: { readonly signer: string; readonly url: URL }[] = [];

  const http = HttpClient.make((request) =>
    Effect.gen(function* respond() {
      const url = new URL(request.url);

      calls.push({
        signer: yield* issuerOf(request.headers.authorization ?? ""),
        url,
      });

      const { body, status } = answer(url.searchParams.get("did") ?? "");

      return HttpClientResponse.fromWeb(
        request,
        Response.json(body, { status })
      );
    }).pipe(Effect.orDie)
  );

  const base = harness(yield* fs.makeTempDirectoryScoped(), http, [], {
    reserved: { desk: { aliases: ["front-desk"], did: RESERVED } },
    secrets: new Map([[HOST, JSON.stringify(host)]]),
  });

  const settings = Layer.effect(
    Settings,
    Settings.use((current) =>
      Effect.succeed({
        ...current,
        issuer: Option.some({ endpoint: ENDPOINT, host: HOST }),
      })
    )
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

it.effect.prop(
  "standing --json prints name, did, status and observedAt from one host-signed getStanding request, and needs no Rat King name of its own",
  {
    name: Schema.Literals(["tester", "desk", "front-desk"]),
    observedAt: Schema.NullOr(Schema.Literal("2026-12-23T17:00:00.000Z")),
    status: Schema.Literals(["live", "idle", "retired", "unknown"]),
  },
  ({ name, observedAt, status }) =>
    Effect.gen(function* answers() {
      const did = name === "tester" ? TESTER : RESERVED;

      const { calls, code, printed, signer } = yield* run(name, (asked) => ({
        body:
          observedAt === null
            ? { did: asked, status }
            : { did: asked, observedAt, status },
        status: 200,
      }));

      expect(printed).toEqual({
        command: "standing",
        did,
        name: name === "tester" ? "tester" : "desk",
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
      ).toEqual([[signer, `/xrpc/${GetStanding.Method.nsid}`, did]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);

it.effect.prop(
  "an answer the issuer did not give is a failure with a non-zero exit, never an unknown",
  {
    answer: Schema.Literals(["older-server", "down", "malformed", "wrong-did"]),
  },
  ({ answer }) =>
    Effect.gen(function* refuses() {
      const { code, printed } = yield* run(
        "tester",
        () =>
          ({
            down: { body: { error: "MailboxUnavailable" }, status: 503 },
            malformed: { body: { did: TESTER, status: "awake" }, status: 200 },
            "older-server": { body: { error: "InvalidRequest" }, status: 404 },
            "wrong-did": {
              body: { did: RESERVED, status: "live" },
              status: 200,
            },
          })[answer]
      );

      expect(printed).toMatchObject({
        command: "standing",
        error: { tag: "StandingUnavailable" },
        ok: false,
      });
      expect(printed).not.toHaveProperty("status");
      expect(code).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);
