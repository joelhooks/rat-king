/* oxlint-disable typescript/promise-function-async -- Effect's build adapter returns the subprocess-owned Promise. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";
import { expect } from "vitest";

import {
  identity,
  document,
} from "../../../packages/mailbox-client/test/identity.ts";

const config = (
  vars: Record<string, string>
) => `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (services = [
  (name = "mailbox", worker = .worker),
  (name = "storage", disk = (path = ".", writable = true)),
]);

const worker :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
  compatibilityDate = "2026-10-02",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "AGENT", durableObjectNamespace = (className = "Agent")),
    (name = "AUTH_TOKENS", durableObjectNamespace = (className = "AuthTokens")),
    (name = "ISSUER", durableObjectNamespace = (className = "Issuer")),
    (name = "MAILBOX", durableObjectNamespace = (className = "Mailbox")),
    ${Object.entries(vars)
      .map(
        ([key, value]) => `(name = "${key}", text = ${JSON.stringify(value)}),`
      )
      .join("\n")}
    (name = "SERVICE_DID", text = "did:web:mail.example.invalid"),
  ],
  durableObjectNamespaces = [
    (className = "Agent", enableSql = true, uniqueKey = "agent"),
    (className = "AuthTokens", enableSql = true, uniqueKey = "auth"),
    (className = "Issuer", enableSql = true, uniqueKey = "issuer"),
    (className = "Mailbox", enableSql = true, uniqueKey = "mailbox"),
  ],
  durableObjectStorage = (localDisk = "storage"),
);`;

it.effect(
  "hosted activation recovers delivery without ack across restart, bounds work and keeps skipped mail readable",
  () =>
    Effect.gen(function* hostedActivation() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(() =>
        build({
          bundle: true,
          conditions: ["workerd", "worker", "browser"],
          define: {
            __BUNDLE_COMMIT__: '"fixture"',
            __BUNDLE_VERSION__: '"fixture"',
          },
          entryPoints: [
            "apps/mailbox/test/fixtures/hosted-activation-worker.ts",
          ],
          external: ["cloudflare:workers", "node:*"],
          format: "esm",
          outfile: `${root}/worker.mjs`,
          platform: "browser",
        })
      );

      const pair = yield* Effect.forEach(["one", "two"], (name) =>
        identity(`did:web:${name}.example.invalid`)
      );

      const desk = yield* identity("did:web:desk.example.invalid");

      const docs = yield* Effect.all(
        [...pair, desk].map((entry) => document(entry))
      );

      let output = "";

      for (const phase of ["seed", "restart"]) {
        yield* fs.writeFileString(
          `${root}/config.capnp`,
          config({
            AGENT_DAILY_REQUESTS: "10",
            AGENT_IDENTITIES_CREDENTIAL: JSON.stringify(pair),
            AGENT_MODEL: "faux",
            AGENT_NOTICE_DESK: "desk",
            AGENT_WAKE_SINCE: "2020-01-01T00:00:00Z",
            DID_DOCUMENTS: JSON.stringify(docs),
            HOSTED_AGENTS: JSON.stringify(pair.map((entry) => entry.did)),
            ISSUER_DID_TEMPLATE: "did:web:{agent}.example.invalid",
            PHASE: phase,
          }),
          { mode: 0o600 }
        );

        const child = yield* spawner.spawn(
          ChildProcess.make("workerd", ["test", "config.capnp"], { cwd: root })
        );

        const result = yield* Effect.all(
          {
            code: child.exitCode,
            stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
            stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          },
          { concurrency: "unbounded" }
        );

        output += result.stderr + result.stdout;
        expect(Number(result.code), output).toBe(0);
      }

      expect(
        output.match(
          /Hosted mailbox snapshot unavailable; no inputs reconciled/gu
        )
      ).toHaveLength(6);
      expect(
        output.match(/Hosted wake attempt could not be recorded/gu)
      ).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  30_000
);
