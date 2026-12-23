import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import { expect } from "vitest";

import { makeFakeShell } from "../src/fake-shell.ts";
import { refuse } from "../src/files.ts";
import { HostShell } from "../src/host-shell.ts";
import { startupLayer as namedLayer } from "../src/instance-startup-contract.ts";
import { instanceLayout } from "../src/instance.ts";
import { s3Script } from "../src/s3-script.ts";
import { startupLayer } from "../src/startup-contract.ts";
import { UnitStartup } from "../src/unit-startup.ts";

const host = {
  dataRoot: "/srv/example/mailbox",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const layouts = {
  mailbox: instanceLayout(host, {}),
  named: instanceLayout(host, {
    dataRoot: "/srv/example/one",
    instance: "one",
    portBase: 31_440,
  }),
};

const beforeAnyChange = [
  "environment missing",
  "identity missing",
  "pointer unreachable",
  "pointer read fails",
  "pointer malformed",
  "pointer refused",
] as const;

const afterAChange = [
  "restore fails",
  "import fails",
  "bootstrap fails",
] as const;

const Scenario = Schema.Struct({
  celld: Schema.Literals(["active", "activating", "inactive", "unreadable"]),
  failure: Schema.Literals([...beforeAnyChange, ...afterAChange]),
  instance: Schema.Literals(["mailbox", "named"]),
});

const pointer = {
  "bootstrap fails": { code: 0, stdout: '{"status":404,"version":""}' },
  "pointer malformed": { code: 0, stdout: "not json" },
  "pointer read fails": { code: 1, stdout: "" },
  "pointer refused": { code: 0, stdout: '{"status":500,"version":""}' },
};

const isPointerCase = Schema.is(
  Schema.Literals([
    "bootstrap fails",
    "pointer malformed",
    "pointer read fails",
    "pointer refused",
  ])
);

it.effect.prop(
  "a failed check before celld starts stops nothing unless this attempt changed something and celld is down",
  { scenario: Arbitrary.schema(Scenario) },
  ({ scenario: { celld, failure, instance } }) =>
    Effect.gen(function* failedCheck() {
      const layout = layouts[instance];
      const archive = `${layout.dataRoot}/.mailbox-restore-objects.tar`;
      const fake = yield* makeFakeShell();
      const stopped: string[] = [];

      const files = new Map([
        [
          `${layout.configuration}/celld.env`,
          `CELLD_BUCKET="s3://example"\nS3_ENDPOINT="http://127.0.0.1:${layout.ports.s3}"\n`,
        ],
        [
          `${layout.configuration}/s3.json`,
          JSON.stringify({
            identities: [
              {
                credentials: [
                  { accessKey: "a".repeat(32), secretKey: "b".repeat(64) },
                ],
              },
            ],
          }),
        ],
      ]);

      if (failure === "environment missing") {
        files.delete(`${layout.configuration}/celld.env`);
      }

      if (failure === "identity missing") {
        files.delete(`${layout.configuration}/s3.json`);
      }

      const shell = HostShell.of({
        ...fake.shell,
        exec: (argv) => {
          if (argv[0] === "systemctl" && argv[2] === "stop") {
            stopped.push(argv[3] ?? "missing");

            return Effect.succeed({ code: 0, stdout: "" });
          }

          if (argv[0] === "systemctl") {
            if (celld === "unreadable") {
              return Effect.fail(refuse("Invented unreadable unit state"));
            }

            const state = argv[3] === layout.nodeUnit ? celld : "inactive";

            return Effect.succeed({
              code: argv[2] === "show" || state === "active" ? 0 : 3,
              stdout: `${state}\n`,
            });
          }

          if (argv[2] === s3Script && argv[6] === "pointer") {
            return isPointerCase(failure)
              ? Effect.succeed(pointer[failure])
              : Effect.fail(refuse("Invented lost connection"));
          }

          return Effect.succeed({ code: 1, stdout: "" });
        },
        mkdir: () => Effect.void,
        read: (path) => {
          const text = files.get(path);

          return Effect.succeed(
            text === undefined ? undefined : new TextEncoder().encode(text)
          );
        },
        remove: () => Effect.void,
        rmdir: () => Effect.void,
        stat: (path) =>
          Effect.succeed(
            path === archive && failure === "import fails"
              ? { kind: "file", mode: 0o600 }
              : undefined
          ),
        write: () => Effect.void,
      });

      const restore =
        failure === "restore fails"
          ? Effect.fail(refuse("Invented restore failure"))
          : undefined;

      const contract =
        instance === "mailbox"
          ? startupLayer(host.tailnetIPv4, "scope", archive, restore)
          : namedLayer(host.tailnetIPv4, "scope", archive, restore, layout);

      const failed = yield* UnitStartup.pipe(
        Effect.flatMap((startup) =>
          startup.beforeStart(layout.nodeUnit, host.home)
        ),
        Effect.provide(
          contract.pipe(Layer.provide(Layer.succeed(HostShell, shell)))
        ),
        Effect.isFailure
      );

      const importRan = failure === "import fails" && celld === "inactive";

      const changed =
        importRan ||
        failure === "restore fails" ||
        failure === "bootstrap fails";

      const down = celld === "inactive" || celld === "unreadable";

      expect(failed).toBe(true);
      expect(stopped).toEqual(
        changed && down ? [layout.nodeUnit, layout.storeUnit] : []
      );
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))
    ),
  { arbitrary: { runs: 1000 } }
);
