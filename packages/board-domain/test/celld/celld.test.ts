// @effect-diagnostics nodeBuiltinImport:off -- The celld harness owns a child process, scratch files and a loopback port probe.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  appendFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { providers as cloudflareProviders } from "@alchemy.run/cloudflare";
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare";
import { isCaughtUp } from "@alchemy.run/domain/Read";
import * as Test from "@alchemy.run/test/Vitest";
import {
  Clock,
  Data,
  DateTime,
  Duration,
  Effect,
  Layer,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { assert, expect } from "vitest";

import {
  ClaimLost,
  Message,
  TaskSnapshot,
  threadKey,
} from "../../src/board.ts";
import BoardProofWorker, { BoardProofApi } from "../cloudflare-worker.ts";
import {
  channel,
  owner,
  ownerDigest,
  taskFields,
  taskId,
  taskThread,
} from "../fixtures.ts";

const celldBin = process.env.CELLD_BIN ?? "";

const scratch =
  celldBin === ""
    ? ""
    : mkdtempSync(
        path.join(process.env.CELLD_SCRATCH ?? tmpdir(), "board-celld-")
      );

const { test } = Test.make({
  dev: true,
  dotAlchemy:
    scratch === "" ? ".alchemy/unused" : path.join(scratch, "alchemy"),
  providers: Layer.merge(cloudflareProviders(), domainProviders()),
  sidecar: false,
});

const Snapshot = Schema.Struct({
  channel: Schema.Struct({ messages: Schema.Array(Message) }),
  isolate: Schema.String,
  revision: Schema.String,
  task: TaskSnapshot,
});

const LoopbackAddress = Schema.Struct({ port: Schema.Finite });

class NoLoopbackPort extends Data.TaggedError("NoLoopbackPort")<{
  readonly cause: unknown;
}> {}

const workflowSlotClass = "CelldWorkflowSlot";

const bridgeProxyGet =
  /new Proxy\(this,\{get:\((?<target>\w+),(?<prop>\w+)\)=>\{/u;

const bundleFrom = (dotAlchemy: string) => {
  const root = path.join(dotAlchemy, "bundles");

  const dir = readdirSync(root).find((entry) =>
    entry.endsWith("-BoardProofWorker")
  );

  assert(dir !== undefined, "Alchemy wrote no BoardProofWorker bundle");

  return readFileSync(path.join(root, dir, "cloudflare-worker.js"), "utf-8");
};

const exportsNamed = (bundle: string, localPrefix: string) =>
  [...bundle.matchAll(/(?<local>\w+) as ?"(?<name>[^"]+)"/gu)].flatMap(
    ({ groups }) =>
      groups?.local?.startsWith(localPrefix) === true &&
      groups.name !== undefined
        ? [groups.name]
        : []
  );

const patchedBundle = (bundle: string) => {
  const durableObjectBase = /import ?\{DurableObject as (?<base>\w+)/u.exec(
    bundle
  )?.groups?.base;

  assert(durableObjectBase !== undefined, "bundle imports no DurableObject");
  assert(bridgeProxyGet.test(bundle), "bundle has no Durable Object bridge");

  const body = bundle
    .replaceAll(/import ?"node:string_decoder";/gu, "")
    .replace(bridgeProxyGet, "$&if($<prop>===`then`)return;");

  return `${body}\nexport class ${workflowSlotClass} extends ${durableObjectBase} {}\n`;
};

const celldUnpatched = process.env.CELLD_UNPATCHED === "1";

const celldProject = (bundle: string, revision: string) => {
  const project = path.join(scratch, "project");
  const durableObjects = exportsNamed(bundle, "DurableObjectClass");
  const workflows = exportsNamed(bundle, "WorkflowClass");

  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(project, "cloudflare-worker.js"),
    celldUnpatched ? bundle : patchedBundle(bundle)
  );

  const wranglerConfig = celldUnpatched
    ? {
        compatibility_date: "2026-11-01",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: {
          bindings: durableObjects.map((name) => ({ class_name: name, name })),
        },
        main: "cloudflare-worker.js",
        migrations: [
          {
            new_sqlite_classes: durableObjects,
            tag: "v1",
          },
        ],
        name: "board-proof",
        no_bundle: true,
        vars: { BOARD_PROOF_REVISION: revision },
        workflows: workflows.map((name) => ({
          binding: name,
          class_name: name,
          name: name.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-"),
        })),
      }
    : {
        compatibility_date: "2026-11-01",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: {
          bindings: [
            ...durableObjects.map((name) => ({ class_name: name, name })),
            ...workflows.map((name) => ({
              class_name: workflowSlotClass,
              name,
            })),
          ],
        },
        main: "cloudflare-worker.js",
        migrations: [
          {
            new_sqlite_classes: [...durableObjects, workflowSlotClass],
            tag: "v1",
          },
        ],
        name: "board-proof",
        no_bundle: true,
        vars: { BOARD_PROOF_REVISION: revision },
      };

  writeFileSync(
    path.join(project, "wrangler.json"),
    JSON.stringify(wranglerConfig)
  );

  return { durableObjects, project };
};

const freePort = Effect.callback<unknown, NoLoopbackPort>((resume) => {
  const server = createServer();

  server.once("error", (cause) => {
    resume(Effect.fail(new NoLoopbackPort({ cause })));
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();

    server.close(() => {
      resume(Effect.succeed(address));
    });
  });
}).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(LoopbackAddress)),
  Effect.map(({ port }) => port),
  Effect.orDie
);

const running = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

const exited = (child: ChildProcess) =>
  Effect.callback<boolean>((resume) => {
    if (!running(child)) {
      resume(Effect.succeed(true));

      return;
    }

    child.once("exit", () => {
      resume(Effect.succeed(true));
    });
  });

const signal = (child: ChildProcess, name: NodeJS.Signals) =>
  Effect.sync(() => {
    child.kill(name);
  });

const stopped = (child: ChildProcess) =>
  signal(child, "SIGINT").pipe(
    Effect.andThen(exited(child)),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        signal(child, "SIGKILL").pipe(Effect.andThen(exited(child))),
    })
  );

const celldNode = (project: string, port: number, log: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(
        celldBin,
        ["dev", project, "--port", String(port), "--no-watch", "--logs"],
        {
          env: { ...process.env, NO_COLOR: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      const out = createWriteStream(log);

      child.stdout.pipe(out);
      child.stderr.pipe(out);

      return child;
    }),
    stopped
  );

const inspect = (url: string) =>
  HttpClient.get(`${url}/inspect`).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(Snapshot))
  );

const ready = (url: string, child: ChildProcess, log: string) =>
  Effect.suspend(() =>
    running(child)
      ? inspect(url)
      : Effect.die(`celld exited before serving; see ${log}`)
  ).pipe(
    Effect.retry({
      schedule: Schedule.spaced("250 millis"),
      times: 240,
      while: () => running(child),
    })
  );

const logMentions = (log: string, text: string) =>
  Effect.sync(() => readFileSync(log, "utf-8").includes(text));

const probe = Schedule.spaced("250 millis");

const progress = (line: string) =>
  DateTime.now.pipe(
    Effect.flatMap((now) =>
      Effect.sync(() => {
        appendFileSync(
          path.join(scratch, "progress.log"),
          `${DateTime.formatIso(now)} ${line}\n`
        );
      })
    )
  );

const step =
  (name: string, limit: Duration.Input = "20 seconds") =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    progress(`start ${name}`).pipe(
      Effect.andThen(effect),
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () =>
          Effect.die(
            `celld step timed out after ${Duration.format(Duration.fromInputUnsafe(limit))}: ${name}`
          ),
      }),
      Effect.tap(() => progress(`done  ${name}`))
    );

test.provider.skipIf(celldBin === "")(
  "celld dev runs Board on Domain's Durable Object host: lease alarm across a restart, then CaughtUp",
  (stack) =>
    Effect.gen(function* proveBoardOnCelld() {
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's scratch adapter erases provider errors; fail the test on any defect.
      yield* stack
        .deploy(
          Effect.gen(function* prepare() {
            return { worker: yield* BoardProofWorker };
          })
        )
        .pipe(Effect.orDie);

      const bundle = bundleFrom(path.join(scratch, "alchemy"));
      const { durableObjects, project } = celldProject(bundle, "1");

      expect(durableObjects).toContain("Board.TaskAggregate");

      const port = yield* freePort;
      const url = `http://127.0.0.1:${port}`;

      const first = yield* Effect.scoped(
        Effect.gen(function* firstNode() {
          const log = path.join(scratch, "celld-1.log");

          yield* ready(url, yield* celldNode(project, port, log), log).pipe(
            step("first node ready", "90 seconds")
          );

          const api = yield* BoardProofApi.clientHttp(url);

          yield* api.OpenChannel(channel, { owner }).pipe(step("OpenChannel"));

          const post = yield* api
            .PostMessage(channel, {
              actor: owner,
              body: "survives restart",
              message: taskThread,
            })
            .pipe(step("PostMessage"));

          expect(post).toMatchObject({
            stream: `Channel/${channel}`,
            version: 2,
          });

          const created = yield* api
            .CreateTask(taskId, taskFields())
            .pipe(step("CreateTask"));

          expect(created).toMatchObject({
            stream: `Task/${taskId}`,
            version: 1,
          });

          const claimed = yield* api
            .ClaimTask(taskId, {
              actor: owner,
              digest: ownerDigest,
              leaseMillis: 30_000,
            })
            .pipe(step("ClaimTask"));

          const snapshot = yield* inspect(url).pipe(
            step("inspect after claim")
          );

          const viewed = yield* api.TaskView.get(taskId, {
            atLeast: claimed,
          }).pipe(
            step("TaskView reaches the claim on the first node", "30 seconds")
          );

          expect(viewed?.phase._tag).toBe("claimed");

          yield* logMentions(log, "scope=Board.ArmClaimExpiryPolicy").pipe(
            Effect.repeat({
              schedule: probe,
              times: 120,
              until: (seen) => seen,
            }),
            Effect.andThen(Effect.sleep("3 seconds")),
            step(
              "ArmClaimExpiry policy reached on the first node",
              "40 seconds"
            )
          );

          return { claimed, post, snapshot };
        })
      );

      const { claim } = first.claimed.reply;

      assert(claim !== null, "Claim did not commit");
      expect(first.snapshot.task?.phase._tag).toBe("claimed");

      yield* Effect.scoped(
        Effect.gen(function* secondNode() {
          const log = path.join(scratch, "celld-2.log");

          const second = yield* ready(
            url,
            yield* celldNode(project, port, log),
            log
          ).pipe(step("second node ready", "90 seconds"));

          expect(second.isolate).not.toBe(first.snapshot.isolate);
          expect(second.channel.messages).toMatchObject([
            { body: "survives restart", message: taskThread },
          ]);
          expect(second.task).toEqual(first.snapshot.task);
          expect(yield* Clock.currentTimeMillis).toBeLessThan(claim.until);

          const api = yield* BoardProofApi.clientHttp(url);

          const expired = yield* api.TaskView.get(taskId, {
            atLeast: first.claimed,
          }).pipe(
            Effect.repeat({
              schedule: probe,
              times: 360,
              until: (task) => task?.epoch === claim.epoch + 1,
            }),
            step("TaskView epoch advanced by the lease alarm", "90 seconds")
          );

          expect(expired?.phase._tag).toBe("ready");
          expect(expired?.epoch).toBe(claim.epoch + 1);

          const rejected = yield* api
            .CompleteTask(taskId, {
              actor: owner,
              digest: ownerDigest,
              epoch: claim.epoch,
              result: "stale",
            })
            .pipe(Effect.flip, step("stale CompleteTask"));

          expect(rejected).toEqual(new ClaimLost({ reason: "StaleEpoch" }));

          const thread = yield* api.ThreadView.get(
            threadKey(channel, taskThread),
            { atLeast: first.post }
          ).pipe(
            Effect.repeat({
              schedule: probe,
              times: 80,
              until: (state) => state?.taskLabel?.value === "ready",
            }),
            step("ThreadView label ready", "30 seconds")
          );

          expect(thread?.taskLabel).toStrictEqual({
            key: "board.task",
            value: "ready",
          });

          const frames = yield* api.TaskView.events(taskId).pipe(
            Stream.take(4),
            Stream.runCollect,
            step("TaskView events to CaughtUp", "20 seconds")
          );

          expect(
            frames.map((frame) =>
              isCaughtUp(frame) ? frame._tag : frame.event.transition
            )
          ).toStrictEqual([
            "TaskCreated",
            "TaskClaimed",
            "ClaimExpired",
            "CaughtUp",
          ]);
        })
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  { timeout: 420_000 }
);
