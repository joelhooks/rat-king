import * as Test from "@alchemy.run/test/Vitest";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Output from "alchemy/Output";
import { State } from "alchemy/State";
import {
  Arbitrary,
  Context,
  Effect,
  Fiber,
  Layer,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { AfterPublish } from "../src/after-publish.ts";
import { stageDeploymentFiles } from "../src/deployment-stage.ts";
import { Deployment, DeploymentProvider } from "../src/deployment.ts";
import { makeFakeShell } from "../src/fake-shell.ts";
import { textDigest } from "../src/files.ts";
import { HostShell } from "../src/host-shell.ts";
import { HostDirectoryProvider, RemoteFileProvider } from "../src/providers.ts";
import { checkedStack } from "./checked-stack.ts";
import {
  deployReceipt,
  isWorkerInstall,
  nodeState,
  readsNodeState,
} from "./instance-worker-model.ts";

const Sick = Schema.Literals([
  "error page",
  "no answer",
  "other commit",
  "transport failure",
]);

const Bad = Schema.Literals([...Sick.literals, "no identity", "never loads"]);

const Bundle = Schema.Literals([...Bad.literals, "good", "good too"]);

type Kind = typeof Bundle.Type;

const Rollback = Schema.Struct({
  history: Schema.Array(Bundle).check(Schema.isMaxLength(4)),
  last: Bad,
  staged: Schema.Boolean,
  target: Schema.Literals(["good", "good too"]),
});

const isGood = (kind: Kind) => kind === "good" || kind === "good too";

const bundle = (kind: Kind) => `export default ${JSON.stringify(kind)};`;

const kindOf = (text: string) =>
  Schema.decodeUnknownSync(Bundle)(
    JSON.parse(text.slice("export default ".length, -1))
  );

const versionOf = (kind: Kind) => textDigest(bundle(kind)).slice(0, 16);

const home = "/home/example";

const configurationRoot = `${home}/.config/rat-king`;

const configuration = JSON.stringify({
  compatibility_date: "2026-10-04",
  compatibility_flags: [],
  durable_objects: { bindings: [] },
  main: "worker.mjs",
  migrations: [],
  name: "example-worker",
  no_bundle: true,
  vars: {},
});

interface Node {
  pointer: Kind | undefined;
  publishes: number;
  refusesPublish: boolean;
  serving: Kind | undefined;
  stalled: boolean;
  synced: (Kind | undefined)[];
}

class Celld extends Context.Service<Celld, Node>()("Test/RollbackCelld") {}

const answer = (
  kind: Kind | undefined,
  request: HttpClientRequest.HttpClientRequest
): Effect.Effect<Response, HttpClientError.HttpClientError> => {
  if (kind === undefined || kind === "no identity") {
    return Effect.succeed(new Response("hello"));
  }

  if (kind === "no answer") {
    return Effect.never;
  }

  if (kind === "error page") {
    return Effect.succeed(new Response("sick", { status: 500 }));
  }

  if (kind === "transport failure") {
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request }),
      })
    );
  }

  const commit = kind === "other commit" ? "someone-else" : kind;

  return Effect.succeed(Response.json({ commit, version: "1" }));
};

const runtime = Layer.effectContext(
  Effect.gen(function* fakeRuntime() {
    const fake = yield* makeFakeShell();

    const node: Node = {
      pointer: undefined,
      publishes: 0,
      refusesPublish: false,
      serving: undefined,
      stalled: false,
      synced: [],
    };

    const exec: typeof fake.shell.exec = (argv) =>
      Effect.gen(function* command() {
        if (isWorkerInstall(argv)) {
          if (node.refusesPublish) {
            return { code: 1, stdout: "" };
          }

          const directory = /deploy '(?<path>[^']+)'/u.exec(argv.join(" "))
            ?.groups?.path;

          const bytes = yield* fake.shell.read(`${directory}/worker.mjs`);
          const kind = kindOf(new TextDecoder().decode(bytes));
          node.pointer = kind;
          node.publishes += 1;

          if (kind !== "never loads") {
            node.serving = kind;
          }

          return {
            code: 0,
            stdout: JSON.stringify(deployReceipt(versionOf(kind))),
          };
        }

        return {
          code: 0,
          stdout:
            readsNodeState(argv) && node.serving !== undefined
              ? JSON.stringify(nodeState(versionOf(node.serving), 1))
              : "",
        };
      });

    return Context.make(Celld, node).pipe(
      Context.add(AfterPublish, {
        run: Effect.sync(() => {
          node.synced.push(node.pointer);
        }),
      }),
      Context.add(HostShell, { ...fake.shell, exec }),
      Context.add(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          answer(node.stalled ? "no answer" : node.serving, request).pipe(
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, response)
            )
          )
        )
      )
    );
  })
);

const { test } = Test.make({
  providers: Layer.mergeAll(
    DeploymentProvider(),
    HostDirectoryProvider(),
    RemoteFileProvider()
  ).pipe(Layer.provideMerge(runtime)),
  stage: "deployment-rollback-tests",
});

const declaration = (kind: Kind, directory: string) => ({
  binary: `${home}/.local/share/rat-king/bin/celld`,
  bundle: bundle(kind),
  commit: kind,
  configuration,
  directory,
  environmentFile: `${configurationRoot}/celld.env`,
  internalUrl: "http://127.0.0.1:18788",
  version: "1",
  workerUrl: "http://203.0.113.10:18787",
});

const graph = (kind: Kind, staged: boolean) =>
  Effect.gen(function* declare() {
    const props = declaration(kind, `${configurationRoot}/mailbox-deployment`);

    if (!staged) {
      return yield* Deployment("worker", props);
    }

    const files = yield* stageDeploymentFiles(home, props, true);

    return yield* Deployment(
      "worker",
      Output.all(...files).pipe(Output.map(() => props))
    );
  });

const settle = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* passTime() {
    const fiber = yield* Effect.forkChild(program);

    yield* TestClock.adjust("5 seconds").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("1 millis"))),
      Effect.repeat(
        Schedule.recurs(100_000).pipe(
          Schedule.while(() => fiber.pollUnsafe() === undefined)
        )
      )
    );

    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

const apply = (scratch: ScratchStack, kind: Kind, staged: boolean) =>
  settle(checkedStack(scratch).refusal(graph(kind, staged)));

const reset = Effect.fn("resetCelld")(function* resetCelld(
  scratch: ScratchStack
) {
  yield* checkedStack(scratch).destroy();
  const shell = yield* HostShell;
  const directory = `${configurationRoot}/mailbox-deployment`;

  for (const name of ["worker.mjs", "wrangler.json"]) {
    if ((yield* shell.stat(`${directory}/${name}`)) !== undefined) {
      yield* shell.remove(`${directory}/${name}`);
    }
  }

  if ((yield* shell.stat(directory)) !== undefined) {
    yield* shell.rmdir(directory);
  }

  const node = yield* Celld;
  node.pointer = undefined;
  node.publishes = 0;
  node.refusesPublish = false;
  node.serving = undefined;
  node.stalled = false;
  node.synced = [];

  return node;
});

test.provider(
  "after a good deploy and any run of good and bad ones, applying a good Worker makes it the one served and the one published, applying it again publishes nothing, and what follows a publish runs once for each, good or bad",
  (scratch) =>
    Effect.gen(function* rollback() {
      const goBack = Effect.fn("goBack")(function* goBack({
        history,
        last,
        staged,
        target,
      }: typeof Rollback.Type) {
        const node = yield* reset(scratch);

        for (const kind of ["good" as const, ...history, last]) {
          const before = node.publishes;
          const applied = yield* apply(scratch, kind, staged);
          expect(applied === "", kind).toBe(isGood(kind));
          expect(node.synced.splice(0), kind).toEqual(
            node.publishes === before ? [] : [kind]
          );
        }

        const back = yield* apply(scratch, target, staged);
        expect(back).toBe("");
        expect(node.serving).toBe(target);
        expect(node.pointer).toBe(target);

        const { publishes } = node;
        yield* apply(scratch, target, staged);
        expect(node.publishes).toBe(publishes);

        return true;
      });

      for (const last of Bad.literals) {
        for (const staged of [true, false]) {
          yield* goBack({ history: [], last, staged, target: "good" });
        }
      }

      const result = yield* Arbitrary.checkEffect(
        Arbitrary.schema(Rollback),
        goBack,
        { runs: 40 }
      );

      expect(result._tag, Arbitrary.formatCheckFailure(result)).toBe("Passed");
    })
);

test.provider(
  "a good Worker replaces a first deploy that came up bad",
  (scratch) =>
    Effect.gen(function* firstDeploy() {
      for (const bad of Bad.literals) {
        const node = yield* reset(scratch);
        expect(yield* apply(scratch, bad, true), bad).toContain("timed out");
        expect(yield* apply(scratch, "good", true), bad).toBe("");
        expect(node.serving).toBe("good");
        expect(node.pointer).toBe("good");
      }
    })
);

test.provider(
  "applying the same version again publishes it if its Worker has gone bad and leaves a healthy recorded one alone",
  (scratch) =>
    Effect.gen(function* sameVersion() {
      const state = yield* yield* State;

      for (const recorded of [true, false]) {
        for (const gone of [undefined, ...Bad.literals]) {
          const node = yield* reset(scratch);
          yield* apply(scratch, "good", true);

          if (!recorded) {
            yield* state.deleteStack({
              stack: scratch.name,
              stage: scratch.stage,
            });
          }

          if (gone !== undefined) {
            node.serving = gone;
          }

          const { publishes } = node;
          const again = yield* apply(scratch, "good", true);
          const label = JSON.stringify({ gone, recorded });
          expect(again, label).toBe("");
          expect(node.serving, label).toBe("good");
          expect(node.publishes - publishes, label).toBe(
            gone === undefined && recorded ? 0 : 1
          );
        }
      }
    })
);

test.provider(
  "going back moves the pointer back even when no earlier deploy was recorded and the good Worker is still the one answering",
  (scratch) =>
    Effect.gen(function* unrecorded() {
      const state = yield* yield* State;

      for (const start of ["new instance", "lost record"] as const) {
        const node = yield* reset(scratch);

        if (start === "lost record") {
          expect(yield* apply(scratch, "good", true), start).toBe("");
          yield* state.deleteStack({
            stack: scratch.name,
            stage: scratch.stage,
          });
          node.refusesPublish = true;
        }

        node.stalled = true;
        expect(yield* apply(scratch, "good", true), start).not.toBe("");
        node.stalled = false;
        node.refusesPublish = false;

        expect(yield* apply(scratch, "never loads", true), start).toContain(
          "timed out"
        );
        expect([node.serving, node.pointer], start).toEqual([
          "good",
          "never loads",
        ]);

        expect(yield* apply(scratch, "good", true), start).toBe("");
        expect([node.serving, node.pointer], start).toEqual(["good", "good"]);
      }
    })
);

test.provider(
  "a deployment directory outside our own roots is refused whatever its Worker answers",
  (scratch) =>
    Effect.gen(function* foreign() {
      const node = yield* reset(scratch);
      const shell = yield* HostShell;
      const props = declaration("good", `${home}/.config/someone-else`);
      yield* shell.mkdir({ mode: 0o700, path: props.directory });

      for (const [name, text] of [
        ["worker.mjs", props.bundle],
        ["wrangler.json", props.configuration],
      ] as const) {
        yield* shell.write({
          bytes: new TextEncoder().encode(text),
          mode: 0o600,
          path: `${props.directory}/${name}`,
        });
      }

      for (const serving of ["good", ...Sick.literals] as const) {
        node.serving = serving;

        const refused = yield* settle(
          checkedStack(scratch).refusal(Deployment("worker", props))
        );

        expect(refused, serving).toContain("OwnedBySomeoneElse");
        expect(node.publishes).toBe(0);
      }
    })
);
