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

      const operator = yield* identity("did:web:operator.example.invalid");

      const reader = yield* identity("did:web:reader.example.invalid");

      const docs = yield* Effect.all(
        [...pair, desk, operator, reader].map((entry) => document(entry))
      );

      let output = "";

      for (const phase of [
        "bad-signing",
        "bad-agreement",
        "hosted-desk",
        "no-desk-key",
        "seed",
        "restart",
      ]) {
        const identities = pair.map((entry, index) =>
          index === 0
            ? {
                ...entry,
                agreement:
                  phase === "bad-agreement" ? desk.agreement : entry.agreement,
                signing: phase === "bad-signing" ? desk.signing : entry.signing,
              }
            : entry
        );

        const hosts = pair.map((entry) => entry.did);
        hosts.push("did:web:archive.example.invalid");

        if (phase === "hosted-desk") {
          hosts.push(desk.did);
        }

        const documents = docs.map((entry) =>
          entry.id === desk.did && phase === "no-desk-key"
            ? { ...entry, keyAgreement: [] }
            : entry
        );

        const threshold: Record<string, string> = {};

        if (phase === "restart") {
          threshold.AGENT_UNSETTLED_MS = "300000";
        }

        yield* fs.writeFileString(
          `${root}/config.capnp`,
          config({
            AGENT_DAILY_REQUESTS: "10",
            AGENT_IDENTITIES_CREDENTIAL: JSON.stringify(identities),
            AGENT_MODEL: "faux",
            AGENT_NOTICE_DESK: "desk",
            AGENT_STATUS_READER_DID: reader.did,
            ...threshold,
            AGENT_WAKE_SINCE: "2020-01-01T00:00:00Z",
            DESK_FIXTURE: JSON.stringify(desk),
            DID_DOCUMENTS: JSON.stringify(documents),
            HOSTED_AGENTS: JSON.stringify(hosts),
            ISSUER_DID_TEMPLATE: "did:web:{agent}.example.invalid",
            OBSERVER_DIDS: JSON.stringify([reader.did]),
            OPERATOR_DIDS: JSON.stringify([operator.did]),
            OPERATOR_FIXTURE: JSON.stringify(operator),
            PHASE: phase,
            READER_FIXTURE: JSON.stringify(reader),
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
      expect(output.match(/Hosted mailbox has overdue mail/gu)).toHaveLength(4);
      expect(
        output.match(/Hosted mailbox age check unavailable/gu)
      ).toHaveLength(1);
      expect(output.match(/Hosted skip evidence unavailable/gu)).toHaveLength(
        1
      );
      expect(
        output.match(/Hosted wake attempt could not be recorded/gu)
      ).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  90_000
);
