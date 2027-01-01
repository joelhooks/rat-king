import * as Test from "@alchemy.run/test/Vitest";
import { it } from "@effect/vitest";
import { noopSession } from "alchemy/Report";
import {
  Arbitrary,
  Clock,
  Context,
  Effect,
  Fiber,
  Layer,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { AfterPublish } from "../src/after-publish.ts";
import { DeploymentError } from "../src/deployment-config.ts";
import {
  Deployment,
  DeploymentProvider,
  bindingConfigurationScriptFor,
} from "../src/deployment.ts";
import type { DeploymentAttributes } from "../src/deployment.ts";
import { makeFakeShell } from "../src/fake-shell.ts";
import { HostShell } from "../src/host-shell.ts";
import { checkedStack } from "./checked-stack.ts";
import {
  celldVersion,
  deployReceipt,
  isWorkerInstall,
  nodeState,
  readsNodeState,
} from "./instance-worker-model.ts";

class Commands extends Context.Service<Commands, (readonly string[])[]>()(
  "Test/DeploymentCommands"
) {}

const identity = { commit: "example-commit", version: "example-version" };

const props = {
  ...identity,
  binary: "/home/example/.local/share/rat-king/bin/celld",
  bindingsFile: "/home/example/.config/rat-king/bindings.json",
  bundle: "export default {};",
  configuration: JSON.stringify({
    compatibility_date: "2026-10-04",
    compatibility_flags: [],
    durable_objects: { bindings: [] },
    main: "worker.mjs",
    migrations: [],
    name: "example-worker",
    no_bundle: true,
    vars: {},
  }),
  directory: "/home/example/.config/rat-king/mailbox-deployment",
  environmentFile: "/home/example/.config/rat-king/celld.env",
  internalUrl: "http://127.0.0.1:18788",
  workerUrl: "http://203.0.113.10:18787",
};

const runtime = Layer.effectContext(
  Effect.gen(function* fakeRuntime() {
    const fake = yield* makeFakeShell();
    const commands: (readonly string[])[] = [];

    return Context.make(Commands, commands).pipe(
      Context.add(HostShell, {
        ...fake.shell,
        exec: (argv) =>
          Effect.sync(() => {
            commands.push(argv);

            return {
              code: 0,
              stdout: JSON.stringify(
                readsNodeState(argv)
                  ? nodeState(celldVersion, 1)
                  : deployReceipt(celldVersion)
              ),
            };
          }),
      }),
      Context.add(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(identity))
          )
        )
      )
    );
  })
);

const reconcile = Effect.fn(function* reconcile(
  news: typeof props,
  output?: DeploymentAttributes
) {
  const provider = yield* Deployment.Provider;

  return yield* provider.reconcile({
    bindings: [],
    fqn: "worker",
    id: "worker",
    instanceId: "worker",
    news,
    olds: output,
    output,
    session: noopSession,
  });
});

const readbackFault = Schema.Literals(["prefix", "worker", "receipt", "state"]);

const wrongPrefix = "deploy/other-worker/same-version";

const wrongWorker = { commit: "other-commit", version: "other-version" };

const adoptionFixture = Effect.fn(function* adoptionFixture(
  delayMs: number,
  fault?: typeof readbackFault.Type
) {
  const fake = yield* makeFakeShell();
  const previous = "320013d44afc20c7";
  let served = previous;
  let published = previous;
  let publishedAt = 0;
  let generation = 0;
  let deploys = 0;
  let reloads = 0;

  const exec: typeof fake.shell.exec = (argv) =>
    Effect.gen(function* command() {
      const now = yield* Clock.currentTimeMillis;

      if (isWorkerInstall(argv)) {
        deploys += 1;
        published = deploys === 1 ? previous : celldVersion;
        publishedAt = now;

        return {
          code: 0,
          stdout:
            fault === "receipt"
              ? "not json"
              : JSON.stringify(deployReceipt(published)),
        };
      }

      if (argv[0] === "curl" && argv.at(-1)?.endsWith("/reload") === true) {
        reloads += 1;
        served = published;
        generation += 1;
      }

      if (readsNodeState(argv)) {
        if (served !== published && now - publishedAt >= delayMs) {
          served = published;
          generation += 1;
        }

        const state = nodeState(served, generation + 1);

        if (fault === "prefix") {
          state.deployment.prefix = wrongPrefix;
        }

        return {
          code: 0,
          stdout:
            fault === "state" ? '{"deployment":{}}' : JSON.stringify(state),
        };
      }

      return { code: 0, stdout: "" };
    });

  const providers = DeploymentProvider().pipe(
    Layer.provide(AfterPublish.nothing),
    Layer.provide(
      Layer.merge(
        Layer.succeed(HostShell, { ...fake.shell, exec }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(fault === "worker" ? wrongWorker : identity)
              )
            )
          )
        )
      )
    )
  );

  return {
    counts: () => ({ adoptions: generation, deploys, reloads }),
    previous,
    providers,
  };
});

const change = (kind: "bundle" | "configuration") =>
  kind === "bundle"
    ? { ...props, bundle: "export default { fetch: () => new Response() };" }
    : {
        ...props,
        configuration: props.configuration.replace(
          '"vars":{}',
          '"vars":{"REGION":"example"}'
        ),
      };

it.effect.prop(
  "bundle and Wrangler config updates each adopt once without a forced reload",
  {
    kind: Arbitrary.schema(Schema.Literals(["bundle", "configuration"])),
    seconds: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 32, minimum: 1 }))
    ),
  },
  ({ kind, seconds }) =>
    Effect.gen(function* update() {
      const fixture = yield* adoptionFixture(seconds * 1000);

      const first = yield* reconcile(props).pipe(
        Effect.provide(fixture.providers)
      );

      const fiber = yield* reconcile(change(kind), first).pipe(
        Effect.provide(fixture.providers),
        Effect.forkChild
      );

      yield* TestClock.adjust(`${seconds + 1} seconds`);
      yield* Fiber.join(fiber);

      expect(fixture.counts()).toEqual({
        adoptions: 1,
        deploys: 2,
        reloads: 0,
      });
    })
);

it.effect(
  "a config update whose pointer never adopts fails with the expected and observed celld versions",
  () =>
    Effect.gen(function* timeout() {
      const fixture = yield* adoptionFixture(Infinity);

      const first = yield* reconcile(props).pipe(
        Effect.provide(fixture.providers)
      );

      const fiber = yield* reconcile(change("configuration"), first).pipe(
        Effect.provide(fixture.providers),
        Effect.result,
        Effect.forkChild
      );

      yield* TestClock.adjust("90 seconds");

      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result)).toBe(true);

      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(DeploymentError);

        if (Schema.is(DeploymentError)(result.failure)) {
          expect(result.failure.reason).toContain(
            `expected celld version ${celldVersion}`
          );
          expect(result.failure.reason).toContain(
            `last observed ${fixture.previous}`
          );
        }
      }

      expect(fixture.counts()).toEqual({
        adoptions: 0,
        deploys: 2,
        reloads: 0,
      });
    })
);

const faultReasons = {
  prefix: ["deploy/example-worker/320013d44afc20c7", wrongPrefix],
  receipt: ["Invalid celld deploy receipt"],
  state: ["last observed unavailable", "Malformed node /state response"],
  worker: [
    identity.version,
    identity.commit,
    wrongWorker.version,
    wrongWorker.commit,
    "Worker identity mismatch",
  ],
};

it.effect.each(readbackFault.literals)(
  "rejects %s readback faults with a typed diagnostic",
  (fault) =>
    Effect.gen(function* rejectedReadback() {
      const fixture = yield* adoptionFixture(0, fault);

      const fiber = yield* reconcile(props).pipe(
        Effect.provide(fixture.providers),
        Effect.result,
        Effect.forkChild
      );

      if (fault !== "receipt") {
        yield* TestClock.adjust("75 seconds");
      }

      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result)).toBe(true);

      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(DeploymentError);

        if (Schema.is(DeploymentError)(result.failure)) {
          for (const reason of faultReasons[fault]) {
            expect(result.failure.reason).toContain(reason);
          }
        }
      }

      expect(fixture.counts()).toEqual({
        adoptions: 0,
        deploys: 1,
        reloads: 0,
      });
    })
);

const { test } = Test.make({
  providers: DeploymentProvider().pipe(
    Layer.provide(AfterPublish.nothing),
    Layer.provideMerge(runtime)
  ),
  stage: "deployment-secret-tests",
});

test.provider(
  "provider forwards custom deployment secret names to private binding generation",
  (scratch) =>
    Effect.gen(function* wiring() {
      const secretNames = ["GATE_CREDENTIAL"];
      yield* checkedStack(scratch).deploy(
        Deployment("worker", { ...props, secretNames })
      );
      const commands = yield* Commands;
      expect(commands.find((argv) => argv[0] === "python3")?.[2]).toBe(
        bindingConfigurationScriptFor(secretNames)
      );
    })
);

test.provider(
  "default deployment fingerprint keeps main 920884e bytes",
  (scratch) =>
    Effect.gen(function* compatibility() {
      const output = yield* checkedStack(scratch).deploy(
        Deployment("worker", props)
      );

      expect(output.sha256).toMatchSnapshot();

      const equivalent = yield* checkedStack(scratch).plan(
        Deployment("worker", {
          ...props,
          secretNames: [
            "AGENT_IDENTITIES_CREDENTIAL",
            "MODEL_GATEWAY_CREDENTIAL",
            "CLAUDE_SIDECAR_CREDENTIAL",
          ],
        })
      );

      expect(
        Object.values(equivalent.resources).map((resource) => resource.action)
      ).toEqual(["noop"]);

      const changed = yield* checkedStack(scratch).plan(
        Deployment("worker", { ...props, secretNames: ["GATE_CREDENTIAL"] })
      );

      expect(
        Object.values(changed.resources).map((resource) => resource.action)
      ).toEqual(["update"]);
    })
);
