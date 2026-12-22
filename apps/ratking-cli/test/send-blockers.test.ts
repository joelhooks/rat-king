// @effect-diagnostics nodeBuiltinImport:off -- Local Node HTTP server is the CLI subprocess test boundary.
/* oxlint-disable typescript/promise-function-async -- Lazy WebCrypto test adapters. */
import * as http from "node:http";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { importAgreement } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import {
  didFor,
  provisionLabel,
  scriptSecretName,
  secretName,
} from "@rat-king/ratking-client/name";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import { readReceipts } from "@rat-king/ratking-client/receipt-ledger";
import {
  Arbitrary,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { open } from "../../../packages/envelope/src/envelope.ts";
import { plaintextBody } from "../../../packages/envelope/src/signed.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { withLock } from "../../../packages/ratking-client/src/lock.ts";
import { fakeMailbox, SERVICE } from "./fixture.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname;

const CLI_BIN = "apps/ratking-cli/bin/ratking.ts";

const DID_TEMPLATE = "did:web:{agent}.agents.example.invalid";

const Diagnostic = Schema.Struct({
  failed: Schema.String,
  next: Schema.String,
  why: Schema.String,
});

const SentReport = Schema.Struct({
  delivered: Schema.Struct({
    id: Schema.String,
    seq: Schema.Int,
    to: Schema.String,
  }),
  ok: Schema.Literal(true),
});

interface LocalMailboxOptions {
  readonly documents?: ReadonlyMap<string, Schema.Json>;
  readonly rejectRecipient?: string;
  readonly routes?: ReadonlyMap<
    string,
    { readonly body: Schema.Json; readonly status: number }
  >;
}

class LocalMailboxError extends Schema.TaggedError<LocalMailboxError>()(
  "LocalMailboxError",
  { reason: Schema.String }
) {}

const respondJson = (
  response: http.ServerResponse,
  status: number,
  body: Schema.Json
) => {
  response.writeHead(status, { "content-type": "application/json" });

  response.end(JSON.stringify(body));
};

const startLocalMailbox = (options: LocalMailboxOptions = {}) =>
  Effect.acquireRelease(
    Effect.callback<
      {
        readonly attemptedRecipients: string[];
        readonly origin: string;
        readonly sends: Defs.EncryptedEnvelopeValue[];
        readonly server: http.Server;
      },
      LocalMailboxError
    >((resume) => {
      const sends: Defs.EncryptedEnvelopeValue[] = [];

      const attemptedRecipients: string[] = [];

      const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");

        if (!url.pathname.startsWith("/xrpc/")) {
          respondJson(response, 404, { error: "NotFound" });

          return;
        }

        const nsid = url.pathname.slice("/xrpc/".length);

        if (nsid === "sh.mschf.ratking.identity.resolveRecipient") {
          const name = url.searchParams.get("name") ?? "";

          const route = options.routes?.get(name);

          if (route !== undefined) {
            respondJson(response, route.status, route.body);

            return;
          }

          respondJson(response, 503, { error: "MailboxUnavailable" });

          return;
        }

        if (nsid === "sh.mschf.ratking.mailbox.getPeerDocument") {
          const did = url.searchParams.get("did") ?? "";

          const doc = options.documents?.get(did);

          if (doc !== undefined) {
            respondJson(response, 200, { document: doc });

            return;
          }

          respondJson(response, 404, { error: "NotFound" });

          return;
        }

        if (nsid === "sh.mschf.ratking.runtime.resolveLease") {
          respondJson(response, 404, { error: "LeaseNotFound" });

          return;
        }

        if (nsid === "sh.mschf.ratking.mailbox.send") {
          const chunks: Buffer[] = [];

          request.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
          });

          request.on("end", () => {
            try {
              const raw = Buffer.concat(chunks).toString("utf-8");

              const input = Schema.decodeUnknownSync(
                Schema.fromJsonString(Send.Input)
              )(raw);

              attemptedRecipients.push(input.envelope.aad.recipientDid);

              if (
                options.rejectRecipient !== undefined &&
                input.envelope.aad.recipientDid === options.rejectRecipient
              ) {
                respondJson(response, 403, {
                  error: "Forbidden",
                  message: "Relay target rejected",
                });

                return;
              }

              sends.push(input.envelope);

              respondJson(response, 200, {
                receipt: {
                  message: {
                    messageId: input.envelope.aad.messageId,
                    senderDid: input.envelope.aad.senderDid,
                  },
                  recipientDid: input.envelope.aad.recipientDid,
                  seq: sends.length,
                  state: "accepted",
                },
              });
            } catch {
              if (!response.headersSent) {
                respondJson(response, 500, { error: "ServerError" });
              }
            }
          });

          return;
        }

        respondJson(response, 503, { error: "MailboxUnavailable" });
      });

      server.once("error", (error) => {
        resume(Effect.fail(new LocalMailboxError({ reason: error.message })));
      });

      server.listen(0, "127.0.0.1", () => {
        const address = server.address();

        if (address === null || Predicate.isString(address)) {
          resume(
            Effect.fail(
              new LocalMailboxError({ reason: "Expected TCP server address" })
            )
          );

          return;
        }

        resume(
          Effect.succeed({
            attemptedRecipients,
            origin: `http://127.0.0.1:${address.port}`,
            sends,
            server,
          })
        );
      });
    }),
    ({ server }) =>
      Effect.callback<boolean>((resume) => {
        server.close(() => {
          resume(Effect.succeed(true));
        });
      }).pipe(Effect.asVoid)
  );

const spawnRatking = Effect.fn("SendBlockers.spawnRatking")(
  function* spawnRatking(
    args: readonly string[],
    extraEnv: Readonly<Record<string, string>> = {}
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const env = {
      HOME: process.env.HOME ?? "/nonexistent/ratking-test",
      NO_COLOR: "1",
      PATH: process.env.PATH ?? "",
      ...extraEnv,
    };

    const tmp = process.env.TMPDIR;

    if (tmp !== undefined && tmp !== "") {
      Object.assign(env, { TMPDIR: tmp });
    }

    const cache = process.env.NODE_COMPILE_CACHE;

    if (cache !== undefined && cache !== "") {
      Object.assign(env, { NODE_COMPILE_CACHE: cache });
    }

    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [CLI_BIN, ...args], {
        cwd: REPO_ROOT,
        env,
        extendEnv: false,
        stdin: "ignore",
      })
    );

    const output = yield* Effect.all(
      {
        status: child.exitCode,
        stderr: Stream.runCollect(child.stderr),
        stdout: Stream.runCollect(child.stdout),
      },
      { concurrency: "unbounded" }
    );

    return {
      status: Number(output.status),
      stderr: Buffer.concat(output.stderr).toString("utf-8"),
      stdout: Buffer.concat(output.stdout).toString("utf-8"),
    };
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const importSigningKey = (doc: Defs.DidDocumentValue) =>
  Effect.gen(function* loadKey() {
    const method = doc.verificationMethod.find(
      (entry) => entry.id === `${doc.id}#atproto`
    );

    if (method === undefined) {
      throw new Error("Missing signing verification method");
    }

    return yield* Effect.tryPromise(() =>
      crypto.subtle.importKey(
        "jwk",
        method.publicKeyJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      )
    ).pipe(Effect.orDie);
  });

const ToggleFlag = Schema.Literals([
  "--encrypt",
  "--json",
  "--quiet",
  "--allow-secret",
  "--cc-on-purpose",
]);

it.live.prop(
  "ratking send refuses duplicate boolean flags with exit code 2",
  [Arbitrary.schema(ToggleFlag)],
  ([flag]) =>
    Effect.gen(function* duplicateFlag() {
      const result = yield* spawnRatking(
        ["send", "--to", "peer", "--body", "hello", flag, flag],
        {
          RATKING_CONFIG: "/nonexistent/ratking-duplicate-flag/config.json",
        }
      );

      expect(result.status, result.stderr).toBe(2);

      const diagnostic = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Diagnostic)
      )(result.stderr.trim());

      expect(diagnostic.failed).toBe("ratking send");

      expect(diagnostic.why.length).toBeGreaterThan(0);
    }),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);

it.live.prop(
  "ratking send --completions matches the full root CLI completions",
  [Arbitrary.schema(Schema.Literals(["bash", "zsh", "fish"]))],
  ([shell]) =>
    Effect.gen(function* completionsParity() {
      const env = {
        RATKING_CONFIG: "/nonexistent/ratking-completions/config.json",
      };

      const subcommand = yield* spawnRatking(
        ["send", "--completions", shell],
        env
      );

      const root = yield* spawnRatking(["--completions", shell], env);

      expect(subcommand.status, subcommand.stderr).toBe(0);

      expect(subcommand.stderr).toBe("");

      expect(subcommand.stdout).toBe(root.stdout);

      expect(subcommand.stdout).toContain("inbox");

      expect(subcommand.stdout).toContain("doctor");
    }),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.live.prop(
  "command issuer registration works through ratking send in both secret modes",
  [Arbitrary.schema(Schema.Literals(["systemd", "agent-secrets", "script"]))],
  ([secretMode]) =>
    Effect.gen(function* commandIssuerModes() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-issuer-mode-",
      });

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, "tester"));

      const peer = yield* identity(didFor(DID_TEMPLATE, {}, "peer"));

      const peerDoc = yield* document(peer);

      const mailbox = yield* startLocalMailbox();

      const stateDir = path.join(workspace, "state");

      const credsDir = path.join(workspace, "creds");

      yield* fs.makeDirectory(stateDir, { mode: 0o700, recursive: true });

      yield* fs.makeDirectory(credsDir, { mode: 0o700, recursive: true });

      const directoryPath = path.join(stateDir, "directory.json");

      yield* fs.writeFileString(
        directoryPath,
        JSON.stringify({ peer: { did: peer.did, document: peerDoc } }),
        { mode: 0o600 }
      );

      const markerPath = path.join(workspace, "registered.txt");
      const calls = path.join(workspace, "store-calls.txt");

      const issuerScript = path.join(workspace, "issuer.mjs");

      yield* fs.writeFileString(
        issuerScript,
        [
          'import * as fs from "node:fs";',
          'const didIndex = process.argv.indexOf("--did");',
          'const docIndex = process.argv.indexOf("--document");',
          'const did = didIndex >= 0 ? process.argv[didIndex + 1] : "";',
          'const docPath = docIndex >= 0 ? process.argv[docIndex + 1] : "";',
          'const doc = JSON.parse(fs.readFileSync(docPath, "utf8"));',
          "if (doc.id !== did) { process.exit(1); }",
          `fs.writeFileSync(${JSON.stringify(markerPath)}, did);`,
        ].join("\n"),
        { mode: 0o700 }
      );

      const senderSecretName =
        secretMode === "script"
          ? scriptSecretName("tester")
          : secretName("tester");

      const senderJson = JSON.stringify(sender);

      const config = {
        didTemplate: DID_TEMPLATE,
        directory: directoryPath,
        encrypt: false,
        endpoint: mailbox.origin,
        issuer: { command: [process.execPath, issuerScript] },
        serviceDid: SERVICE,
        state: stateDir,
      };

      const env = {
        RAT_KING_SECRET_SOURCE:
          secretMode === "script" ? "agent-secrets" : secretMode,
      };

      if (secretMode === "systemd") {
        yield* fs.writeFileString(
          path.join(credsDir, senderSecretName),
          senderJson,
          { mode: 0o600 }
        );

        Object.assign(env, { CREDENTIALS_DIRECTORY: credsDir });
      } else {
        const secretsBin = path.join(workspace, "fake-secrets.mjs");

        const available =
          secretMode === "script"
            ? [{ name: senderSecretName }]
            : [
                { name: scriptSecretName("tester") },
                { name: senderSecretName },
              ];

        const secretFile = path.join(workspace, "sender-secret.json");

        yield* fs.writeFileString(secretFile, senderJson, { mode: 0o600 });

        yield* fs.writeFileString(
          secretsBin,
          [
            `#!${process.execPath}`,
            'import * as fs from "node:fs";',
            "const args = process.argv.slice(2).filter((arg) => arg !== '--no-update-check');",
            `fs.appendFileSync(${JSON.stringify(calls)}, args[0] + "\\n");`,
            'if (args[0] === "list") {',
            `  process.stdout.write(JSON.stringify({ ok: true, result: { secrets: ${JSON.stringify(available)} } }));`,
            "  process.exit(0);",
            "}",
            `if (args[0] === "lease" && args[1] === ${JSON.stringify(senderSecretName)}) {`,
            `  process.stdout.write(fs.readFileSync(${JSON.stringify(secretFile)}, "utf8"));`,
            "  process.exit(0);",
            "}",
            "process.exit(1);",
          ].join("\n"),
          { mode: 0o700 }
        );

        Object.assign(config, { secretsCommand: secretsBin });
      }

      const configPath = path.join(workspace, "config.json");

      yield* fs.writeFileString(configPath, JSON.stringify(config), {
        mode: 0o600,
      });

      Object.assign(env, { RATKING_CONFIG: configPath });

      const result = yield* spawnRatking(
        [
          "send",
          "--as",
          "tester",
          "--to",
          "peer",
          "--body",
          "issuer test message",
          "--json",
        ],
        env
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

      expect(yield* fs.readFileString(markerPath)).toBe(sender.did);

      if (secretMode !== "systemd") {
        expect(yield* fs.readFileString(calls)).toBe("list\nlease\n");
      }

      expect(mailbox.sends).toHaveLength(1);

      expect(mailbox.sends[0]?.aad.senderDid).toBe(sender.did);

      expect(mailbox.sends[0]?.aad.recipientDid).toBe(peer.did);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "attached send forks relay copy without blocking on a stalled relay and still admits the copy while alive",
  [
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Literals(["accept", "stall"])),
  ],
  ([encrypt, relayOutcome]) =>
    Effect.gen(function* relayCopyBase() {
      const fs = yield* FileSystem.FileSystem;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-relay-base-",
      });

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, "tester"));

      const peer = yield* identity(didFor(DID_TEMPLATE, {}, "peer"));

      const relayPeer = yield* identity(didFor(DID_TEMPLATE, {}, "other"));

      const senderDoc = yield* document(sender);

      const peerDoc = yield* document(peer);

      const relayDoc = yield* document(relayPeer);

      const relayArrived = yield* Deferred.make<Defs.EncryptedEnvelopeValue>();

      const releaseStall = yield* Deferred.make<boolean>();

      const sends: Defs.EncryptedEnvelopeValue[] = [];

      const fakeHttp = HttpClient.make((request) =>
        Effect.gen(function* respond() {
          const url = new URL(request.url);

          const nsid = url.pathname.slice("/xrpc/".length);

          if (nsid === "sh.mschf.ratking.runtime.resolveLease") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "LeaseNotFound" }, { status: 404 })
            );
          }

          if (nsid === "sh.mschf.ratking.mailbox.send") {
            const raw = Predicate.isTagged(request.body, "Uint8Array")
              ? new TextDecoder().decode(request.body.body)
              : "{}";

            const input = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Send.Input)
            )(raw).pipe(Effect.orDie);

            const isRelay = input.envelope.aad.recipientDid === relayPeer.did;

            if (isRelay && relayOutcome === "stall") {
              yield* Deferred.succeed(relayArrived, input.envelope);

              yield* Deferred.await(releaseStall);
            }

            sends.push(input.envelope);

            if (isRelay && relayOutcome === "accept") {
              yield* Deferred.succeed(relayArrived, input.envelope);
            }

            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                receipt: {
                  message: {
                    messageId: input.envelope.aad.messageId,
                    senderDid: input.envelope.aad.senderDid,
                  },
                  recipientDid: input.envelope.aad.recipientDid,
                  seq: sends.length,
                  state: "accepted",
                },
              })
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        })
      );

      const wiring = harness(workspace, fakeHttp, [], {
        encrypt,
        relays: [
          {
            copyOutbound: true,
            fallbackMinutes: 5,
            mode: "front",
            name: "tester",
            to: "other",
          },
        ],
        secrets: new Map([[secretName("tester"), JSON.stringify(sender)]]),
      });

      yield* Effect.gen(function* sendAndVerify() {
        yield* Directory.use((directory) =>
          Effect.all([
            directory.record("tester", senderDoc),
            directory.record("peer", peerDoc),
            directory.record("other", relayDoc),
          ])
        );

        yield* Inbox.use((inbox) => inbox.attach("tester"));

        const delivered = yield* RatKing.use((ratking) =>
          ratking.send("peer", "attached relay message", { encrypt })
        ).pipe(
          Effect.timeoutOrElse({
            duration: "2 seconds",
            orElse: () =>
              Effect.fail(
                new LocalMailboxError({
                  reason: "Primary send blocked on relay copy",
                })
              ),
          })
        );

        const relayEnvelope = yield* Deferred.await(relayArrived).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () =>
              Effect.fail(
                new LocalMailboxError({
                  reason: "Relay copy was never dispatched",
                })
              ),
          })
        );

        if (relayOutcome === "stall") {
          expect(sends).toHaveLength(1);

          yield* Deferred.succeed(releaseStall, true);

          return;
        }

        const rawRelayText = encrypt
          ? new TextDecoder().decode(
              (yield* open({
                envelope: relayEnvelope,
                recipientDid: relayPeer.did,
                recipientKey: yield* importAgreement(relayPeer),
                recipientKeyId: `${relayPeer.did}#encryption`,
                resolveSigningKey: () => importSigningKey(senderDoc),
              })).body
            )
          : yield* plaintextBody(relayEnvelope);

        const record = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              $type: Schema.Literal("sh.mschf.ratking.relay#outbound"),
              body: Schema.String,
              id: Schema.String,
              to: Schema.String,
            })
          )
        )(rawRelayText);

        expect(record.id).toBe(delivered.id);

        expect(record.to).toBe("peer");

        expect(record.body).toBe("attached relay message");
      }).pipe(Effect.provide(wiring));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.live.prop(
  "routing a recipient through resolveRecipient seals to the resolved target instead of a stale local entry",
  [Arbitrary.schema(Schema.Literals(["peer", "ops-role"]))],
  ([target]) =>
    Effect.gen(function* resolvedDidSealing() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-did-mismatch-",
      });

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, "tester"));

      const stalePeer = yield* identity("did:web:stale.agents.example.invalid");

      const resolvedPeer = yield* identity(
        "did:web:resolved.agents.example.invalid"
      );

      const senderDoc = yield* document(sender);

      const staleDoc = yield* document(stalePeer);

      const resolvedDoc = yield* document(resolvedPeer);

      const resolvedWire = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Json)
      )(JSON.stringify(resolvedDoc));

      const routes = new Map([
        [
          target,
          {
            body: {
              chain: [target, "resolved-peer"],
              did: resolvedPeer.did,
              name: "resolved-peer",
            },
            status: 200,
          },
        ],
      ]);

      const mailbox = yield* startLocalMailbox({
        documents: new Map([[resolvedPeer.did, resolvedWire]]),
        routes,
      });

      const stateDir = path.join(workspace, "state");

      const credsDir = path.join(workspace, "creds");

      yield* fs.makeDirectory(stateDir, { mode: 0o700, recursive: true });

      yield* fs.makeDirectory(credsDir, { mode: 0o700, recursive: true });

      yield* fs.writeFileString(
        path.join(credsDir, secretName("tester")),
        JSON.stringify(sender),
        { mode: 0o600 }
      );

      const directoryPath = path.join(stateDir, "directory.json");

      yield* fs.writeFileString(
        directoryPath,
        JSON.stringify({
          [target]: { did: stalePeer.did, document: staleDoc },
          tester: { did: sender.did, document: senderDoc },
        }),
        { mode: 0o600 }
      );

      const configPath = path.join(workspace, "config.json");

      yield* fs.writeFileString(
        configPath,
        JSON.stringify({
          didTemplate: DID_TEMPLATE,
          directory: directoryPath,
          encrypt: true,
          endpoint: mailbox.origin,
          serviceDid: SERVICE,
          state: stateDir,
        }),
        { mode: 0o600 }
      );

      const result = yield* spawnRatking(
        [
          "send",
          "--as",
          "tester",
          "--to",
          target,
          "--body",
          "sealed to authoritative did",
          "--encrypt",
          "--json",
        ],
        {
          CREDENTIALS_DIRECTORY: credsDir,
          RATKING_CONFIG: configPath,
          RAT_KING_SECRET_SOURCE: "systemd",
        }
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

      expect(mailbox.sends).toHaveLength(1);

      const [envelope] = mailbox.sends;

      expect(envelope?.aad.recipientDid).toBe(resolvedPeer.did);

      if (envelope === undefined) {
        return;
      }

      const senderKey = yield* importSigningKey(senderDoc);

      const opened = yield* open({
        envelope,
        recipientDid: resolvedPeer.did,
        recipientKey: yield* importAgreement(resolvedPeer),
        recipientKeyId: `${resolvedPeer.did}#encryption`,
        resolveSigningKey: () => Effect.succeed(senderKey),
      });

      const payload = yield* Schema.decodeUnknownEffect(PayloadJson)(
        new TextDecoder().decode(opened.body)
      );

      expect(payload.body).toBe("sealed to authoritative did");

      const staleAttempt = yield* open({
        envelope,
        recipientDid: stalePeer.did,
        recipientKey: yield* importAgreement(stalePeer),
        recipientKeyId: `${stalePeer.did}#encryption`,
        resolveSigningKey: () => Effect.succeed(senderKey),
      }).pipe(Effect.result);

      expect(Result.isFailure(staleAttempt)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "a T3-row sender sending from the shell without T3CODE_THREAD_ID indexes its sent IDs",
  [Arbitrary.schema(Schema.Literals(["a1b2c3d4", "deadbeef", "0123456789ab"]))],
  ([suffix]) =>
    Effect.gen(function* t3ShellSentIndex() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-t3-sent-",
      });

      const t3Row = `proj/t3-${suffix}`;

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, t3Row));

      const peer = yield* identity(didFor(DID_TEMPLATE, {}, "peer"));

      const senderDoc = yield* document(sender);

      const peerDoc = yield* document(peer);

      const mailbox = yield* startLocalMailbox();

      const stateDir = path.join(workspace, "state");

      yield* fs.makeDirectory(stateDir, { mode: 0o700, recursive: true });

      const senderSecretName = secretName(t3Row);

      const secretFile = path.join(workspace, "t3-secret.json");

      const secretsBin = path.join(workspace, "t3-secrets.mjs");

      yield* fs.writeFileString(secretFile, JSON.stringify(sender), {
        mode: 0o600,
      });

      yield* fs.writeFileString(
        secretsBin,
        [
          `#!${process.execPath}`,
          'import * as fs from "node:fs";',
          "const args = process.argv.slice(2).filter((arg) => arg !== '--no-update-check');",
          'if (args[0] === "list") {',
          `  process.stdout.write(JSON.stringify({ ok: true, result: { secrets: [{ name: ${JSON.stringify(senderSecretName)} }] } }));`,
          "  process.exit(0);",
          "}",
          `if (args[0] === "lease" && args[1] === ${JSON.stringify(senderSecretName)}) {`,
          `  process.stdout.write(fs.readFileSync(${JSON.stringify(secretFile)}, "utf8"));`,
          "  process.exit(0);",
          "}",
          "process.exit(1);",
        ].join("\n"),
        { mode: 0o700 }
      );

      const directoryPath = path.join(stateDir, "directory.json");

      yield* fs.writeFileString(
        directoryPath,
        JSON.stringify({
          peer: { did: peer.did, document: peerDoc },
          [t3Row]: { did: sender.did, document: senderDoc },
        }),
        { mode: 0o600 }
      );

      const configPath = path.join(workspace, "config.json");

      yield* fs.writeFileString(
        configPath,
        JSON.stringify({
          didTemplate: DID_TEMPLATE,
          directory: directoryPath,
          encrypt: false,
          endpoint: mailbox.origin,
          secretsCommand: secretsBin,
          serviceDid: SERVICE,
          state: stateDir,
        }),
        { mode: 0o600 }
      );

      const result = yield* spawnRatking(
        [
          "send",
          "--as",
          t3Row,
          "--to",
          "peer",
          "--body",
          "t3 shell outbound",
          "--json",
        ],
        {
          RATKING_CONFIG: configPath,
          RAT_KING_SECRET_SOURCE: "agent-secrets",
        }
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

      const report = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(SentReport)
      )(result.stdout.trim());

      const receipts = yield* readReceipts(stateDir, { from: t3Row });
      expect(receipts.map((row) => row.id)).toEqual([report.delivered.id]);

      const indexedFile = path.join(
        stateDir,
        "t3-sent",
        provisionLabel(t3Row),
        `${report.delivered.id}.json`
      );

      expect(yield* fs.readFileString(indexedFile)).toBe(
        JSON.stringify(sender.did)
      );

      const dummy = fakeMailbox([]);

      const readerWiring = harness(stateDir, dummy.http, [], {
        secrets: new Map([[senderSecretName, JSON.stringify(sender)]]),
      });

      const indexed = yield* Inbox.use((inbox) =>
        inbox
          .attach(t3Row)
          .pipe(Effect.flatMap(() => inbox.sentBySelf(report.delivered.id)))
      ).pipe(Effect.provide(readerWiring));

      expect(indexed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "a held reserved signer with a malformed directory is refused through ensureIdentity with zero admissions",
  [Arbitrary.schema(Schema.Literals(["broken-json", "invalid-entry"]))],
  ([corruption]) =>
    Effect.gen(function* malformedDirectoryRefusal() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const workspace = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-lock-dir-",
      });

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, "tester"));

      const peer = yield* identity(didFor(DID_TEMPLATE, {}, "peer"));

      const senderDoc = yield* document(sender);

      const peerDoc = yield* document(peer);

      const mailbox = yield* startLocalMailbox();

      const stateDir = path.join(workspace, "state");

      const credsDir = path.join(workspace, "creds");

      yield* fs.makeDirectory(stateDir, { mode: 0o700, recursive: true });

      yield* fs.makeDirectory(credsDir, { mode: 0o700, recursive: true });

      yield* fs.writeFileString(
        path.join(credsDir, secretName("tester")),
        JSON.stringify(sender),
        { mode: 0o600 }
      );

      const documentsPath = path.join(workspace, "documents.json");

      yield* fs.writeFileString(
        documentsPath,
        JSON.stringify([senderDoc, peerDoc]),
        { mode: 0o600 }
      );

      const directoryPath = path.join(stateDir, "directory.json");

      yield* fs.writeFileString(
        directoryPath,
        corruption === "broken-json"
          ? "{not valid json"
          : JSON.stringify({
              tester: { did: "not-a-did", document: senderDoc },
            }),
        { mode: 0o600 }
      );

      const configPath = path.join(workspace, "config.json");

      yield* fs.writeFileString(
        configPath,
        JSON.stringify({
          didTemplate: DID_TEMPLATE,
          directory: directoryPath,
          documents: [documentsPath],
          encrypt: false,
          endpoint: mailbox.origin,
          reserved: {
            peer: { did: peer.did },
            tester: { did: sender.did },
          },
          serviceDid: SERVICE,
          state: stateDir,
        }),
        { mode: 0o600 }
      );

      const result = yield* spawnRatking(
        [
          "send",
          "--as",
          "tester",
          "--to",
          "peer",
          "--body",
          "must not bypass provision lock",
          "--json",
        ],
        {
          CREDENTIALS_DIRECTORY: credsDir,
          RATKING_CONFIG: configPath,
          RAT_KING_SECRET_SOURCE: "systemd",
        }
      );

      expect(result.status).not.toBe(0);

      expect(mailbox.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live(
  "attaching a held registered reserved signer waits for the provision lock before proceeding",
  () =>
    Effect.gen(function* provisionLockSerialization() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const stateDir = yield* fs.makeTempDirectoryScoped({
        prefix: "ratking-lock-serial-",
      });

      const sender = yield* identity(didFor(DID_TEMPLATE, {}, "tester"));

      const senderDoc = yield* document(sender);

      const dummy = fakeMailbox([]);

      const wiring = harness(stateDir, dummy.http, [], {
        reserved: { tester: { did: sender.did } },
        secrets: new Map([[secretName("tester"), JSON.stringify(sender)]]),
      });

      yield* Directory.use((directory) =>
        directory.record("tester", senderDoc)
      ).pipe(Effect.provide(wiring));

      const lockHeld = yield* Deferred.make<boolean>();

      const releaseLock = yield* Deferred.make<boolean>();

      const holder = yield* withLock(
        path.join(stateDir, "locks"),
        "provision",
        Effect.gen(function* holdLock() {
          yield* Deferred.succeed(lockHeld, true);

          yield* Deferred.await(releaseLock);
        })
      ).pipe(Effect.forkChild);

      yield* Deferred.await(lockHeld);

      const attachDone = yield* Deferred.make<string>();

      const attachFiber = yield* Inbox.use((inbox) =>
        inbox.attach("tester")
      ).pipe(
        Effect.tap((result) => Deferred.succeed(attachDone, result.did)),
        Effect.provide(wiring),
        Effect.forkChild
      );

      yield* Effect.sleep("150 millis");

      expect(yield* Deferred.isDone(attachDone)).toBe(false);

      yield* Deferred.succeed(releaseLock, true);

      yield* Fiber.join(holder);

      const attached = yield* Fiber.join(attachFiber);

      expect(attached.did).toBe(sender.did);

      expect(yield* Deferred.await(attachDone)).toBe(sender.did);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);
