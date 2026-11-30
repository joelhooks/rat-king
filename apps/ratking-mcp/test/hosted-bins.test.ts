import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import {
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  fakeMailbox,
  people,
  seeded,
  socketLayer,
} from "../../ratking-cli/test/fixture.ts";
import { probeGrant } from "../src/hosted/admin.ts";
import { readHostedConfig } from "../src/hosted/config.ts";
import {
  hosted as serveConfigured,
  signingKeyFrom,
} from "../src/hosted/main.ts";
import { configFor, hosted, http, SIGNING_KEY } from "./hosted.ts";

const BIN = `${import.meta.dirname}/../bin`;

const run = Effect.fn("Test.runBin")(function* runBin(
  bin: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {}
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [`${BIN}/${bin}`, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
      extendEnv: false,
      stdin: "ignore",
    })
  );

  const [code, stdout, stderr] = yield* Effect.all(
    [
      child.exitCode,
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
    ],
    { concurrency: "unbounded" }
  );

  return { code: Number(code), stderr, stdout };
}, Effect.scoped);

const KeyText = Schema.String.check(Schema.isMaxLength(80));

const leasing = (value: string) =>
  Layer.succeed(
    SecretStore,
    SecretStore.of({
      add: () => Effect.void,
      exists: () => Effect.succeed(true),
      lease: () => Effect.succeed(Redacted.make(value)),
    })
  );

it.effect(
  "the shipped example config decodes against the hosted config schema",
  () =>
    Effect.gen(function* example() {
      const config = yield* readHostedConfig(
        `${import.meta.dirname}/../deploy/hosted.example.json`
      );

      expect(config.exposure).toBe("tailnet");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "the signing key lease is refused below 32 characters after trimming and accepted at or above",
  [KeyText],
  ([value]) =>
    Effect.gen(function* lease() {
      const exit = yield* Effect.exit(
        signingKeyFrom("ratking_mcp_signing_key")
      );

      expect(Exit.isSuccess(exit)).toBe(value.trim().length >= 32);
    }).pipe(Effect.provide(leasing(value)))
);

it.live(
  "the --http entry point serves from a real config file with the signing key leased from the secret store",
  () =>
    Effect.gen(function* entry() {
      const fs = yield* FileSystem.FileSystem;

      const state = yield* fs.makeTempDirectoryScoped();

      const grantState = yield* fs.makeTempDirectoryScoped();

      const configPath = `${grantState}/hosted.json`;

      yield* fs.writeFileString(
        configPath,
        JSON.stringify(configFor(`${grantState}/grants`))
      );

      const who = yield* people;

      const lines: string[] = [];

      const secrets = seeded(who);

      secrets.set("ratking_mcp_signing_key", `  ${SIGNING_KEY}\n`);

      const fiber = yield* Effect.gen(function* serve() {
        yield* Directory.use((directory) =>
          directory.record("peer", who.peerDocument)
        );

        return yield* serveConfigured("tester", configPath, {
          event: (fields) => {
            lines.push(JSON.stringify(fields));
          },
        });
      }).pipe(
        Effect.provide(
          harness(state, fakeMailbox([]).http, [], { secrets }).pipe(
            Layer.provideMerge(socketLayer)
          )
        ),
        Effect.forkScoped
      );

      const Listen = Schema.fromJsonString(
        Schema.Struct({ event: Schema.Literal("listen"), port: Schema.Int })
      );

      let port = Option.none<number>();

      for (
        let attempt = 0;
        attempt < 100 && Option.isNone(port);
        attempt += 1
      ) {
        port = Option.map(
          Option.firstSomeOf(
            lines.map((line) => Schema.decodeUnknownOption(Listen)(line))
          ),
          (listen) => listen.port
        );

        if (Option.isNone(port)) {
          yield* Effect.sleep("100 millis");
        }
      }

      const bound = Option.getOrElse(port, () => 0);

      const metadata = yield* http(
        `http://127.0.0.1:${bound}/.well-known/oauth-authorization-server`
      );

      expect(metadata.status).toBe(200);

      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "the admin CLI exits 2 on bad usage, 1 when the state directory is missing or the token file exists, and 0 with the token written only to a 0600 file",
  () =>
    Effect.gen(function* admin() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      const stateDirectory = `${directory}/grants`;

      yield* fs.makeDirectory(stateDirectory);

      const configPath = `${directory}/hosted.json`;

      yield* fs.writeFileString(
        configPath,
        JSON.stringify({
          ...configFor(stateDirectory),
          preregisteredClients: [
            {
              client_id: "example-client",
              redirect_uris: ["http://127.0.0.1:9/callback"],
            },
          ],
          publicUrl: "https://mcp.example.invalid:8443/",
        })
      );

      const missingPath = `${directory}/missing.json`;

      yield* fs.writeFileString(
        missingPath,
        JSON.stringify(configFor(`${directory}/nowhere`))
      );

      const cases: readonly (readonly [readonly string[], number])[] = [
        [[], 2],
        [["consent", "--config", configPath, "--bogus", "x"], 2],
        [
          [
            "consent",
            "--config",
            configPath,
            "--as",
            "tester",
            "--minutes",
            "0",
          ],
          2,
        ],
        [
          [
            "consent",
            "--config",
            configPath,
            "--as",
            "tester",
            "--minutes",
            "1.5",
          ],
          2,
        ],
        [["probe-grant", "--config", configPath, "--as", "tester"], 2],
        [["revoke", "--config", configPath, "--all", "--grant", "x"], 2],
        [["grants", "--config", missingPath], 1],
        [["consent", "--config", configPath, "--as", "tester"], 2],
        [
          [
            "consent",
            "--config",
            configPath,
            "--as",
            "tester",
            "--client",
            "unknown-client",
            "--out",
            `${directory}/unknown.code`,
          ],
          1,
        ],
      ];

      for (const [args, expected] of cases) {
        expect((yield* run("ratking-mcp-admin.ts", args)).code).toBe(expected);
      }

      const codeFile = `${directory}/consent.code`;

      const issuedCode = yield* run("ratking-mcp-admin.ts", [
        "consent",
        "--config",
        configPath,
        "--as",
        "tester",
        "--client",
        "example-client",
        "--out",
        codeFile,
      ]);

      const code = (yield* fs.readFileString(codeFile)).trim();

      expect(issuedCode.code).toBe(0);
      expect(issuedCode.stdout).toContain(codeFile);
      expect(issuedCode.stdout).not.toContain(code);
      expect((yield* fs.stat(codeFile)).mode % 0o1000).toBe(0o600);

      const tokenFile = `${directory}/probe.token`;

      const issued = yield* run("ratking-mcp-admin.ts", [
        "probe-grant",
        "--config",
        configPath,
        "--as",
        "tester",
        "--out",
        tokenFile,
      ]);

      expect(issued.code).toBe(0);

      const token = (yield* fs.readFileString(tokenFile)).trim();

      expect(token.startsWith("rkrt.")).toBe(true);
      expect(issued.stdout).not.toContain(token);
      expect((yield* fs.stat(tokenFile)).mode % 0o1000).toBe(0o600);

      const again = yield* run("ratking-mcp-admin.ts", [
        "probe-grant",
        "--config",
        configPath,
        "--as",
        "tester",
        "--out",
        tokenFile,
      ]);

      expect(again.code).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);

it.live(
  "the probe binary exits 2 without a token, 1 when the server is unreachable, and 0 with one JSON line on a live server",
  () =>
    Effect.gen(function* probeBin() {
      const server = yield* hosted([]);

      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      yield* probeGrant(
        { ...configFor(server.grantState), publicUrl: server.origin.href },
        "tester",
        30,
        `${directory}/probe.token`
      );

      const token = (yield* fs.readFileString(
        `${directory}/probe.token`
      )).trim();

      expect(
        (yield* run("ratking-mcp-probe.ts", ["--url", server.origin.href])).code
      ).toBe(2);

      expect(
        (yield* run("ratking-mcp-probe.ts", ["--url", "http://127.0.0.1:9/"], {
          RATKING_MCP_PROBE_REFRESH: token,
        })).code
      ).toBe(1);

      const passed = yield* run(
        "ratking-mcp-probe.ts",
        ["--url", server.origin.href],
        { RATKING_MCP_PROBE_REFRESH: token }
      );

      expect(passed.code).toBe(0);
      expect(passed.stdout).toContain('"ok":true');
      expect(passed.stdout).not.toContain(token);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);

it.live(
  "the server binary exits non-zero with a JSON startup failure when the --http config is missing",
  () =>
    Effect.gen(function* serverBin() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      const failed = yield* run(
        "ratking-mcp.ts",
        ["--as", "tester", "--http", `${directory}/missing.json`],
        { HOME: directory }
      );

      expect(failed.code).not.toBe(0);
      expect(failed.stderr).toContain('"failed":"Startup"');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);
