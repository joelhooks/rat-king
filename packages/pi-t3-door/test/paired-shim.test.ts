import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Queue, Schema, Stream } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Scope } from "effect/Scope";
import { expect } from "vitest";

import type { Snapshot } from "../src/adapter.ts";
import {
  ReplySchema,
  Request,
  SocketReply,
  maxStoredReplyBytes,
  replySizeError,
} from "../src/contract.ts";
import type { Inbound } from "../src/contract.ts";
import { openLedger } from "../src/ledger.ts";
import { serveDoor } from "../src/socket.ts";
import { fixtureDir } from "./fixture-dir.ts";

const threadId = "paired";

const createdAt = "2026-01-01T00:00:00Z";

const text = "fence\n```text\n🧪\u2028line\u2029paragraph\n```  ";

const FrameSchema = Schema.fromJsonString(
  Schema.Struct({
    aborted: Schema.optionalKey(Schema.Boolean),
    assistantMessageEvent: Schema.optionalKey(
      Schema.Struct({
        content: Schema.String,
        partial: Schema.Unknown,
      })
    ),
    data: Schema.optionalKey(
      Schema.Struct({
        disposition: Schema.optionalKey(Schema.String),
      })
    ),
    error: Schema.optionalKey(Schema.String),
    id: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(
      Schema.Struct({
        content: Schema.optionalKey(Schema.Unknown),
        errorMessage: Schema.optionalKey(Schema.String),
      })
    ),
    success: Schema.optionalKey(Schema.Boolean),
    type: Schema.String,
  })
);

type Frame = typeof FrameSchema.Type;

const decode = Schema.decodeUnknownEffect(FrameSchema);

const job = (
  id: string,
  runId: string,
  kind: Inbound["kind"] = "root"
): Inbound => ({
  createdAt,
  id,
  kind,
  runId,
  text,
  threadId,
});

const projection = (root: Inbound, steer?: Inbound): Snapshot => ({
  messages: (steer === undefined ? [root] : [root, steer]).map((entry) => ({
    ...entry,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    role: "user",
    streaming: false,
  })),
  runs: [{ id: root.runId, status: "running", userMessageId: root.id }],
  thread: { id: threadId },
  turnItems:
    steer === undefined
      ? []
      : [
          {
            inputIntent: "steer",
            messageId: steer.id,
            runId: root.runId,
            type: "user_message",
          },
        ],
});

const harness = Effect.gen(function* pairedHarness() {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fixtureDir;
  const configPath = `${dir}/config.json`;

  const serverUrl = new URL(
    yield* HttpServer.addressFormattedWith(Effect.succeed)
  );

  serverUrl.hostname = "127.0.0.1";

  const config = {
    notBefore: createdAt,
    piSessionId: "pi",
    readTokenFile: `${dir}/projection-token`,
    stateDir: `${dir}/state`,
    t3Origin: serverUrl.origin,
    threadId,
  };

  yield* fs.writeFileString(config.readTokenFile, "fixture", { mode: 0o600 });
  yield* fs.writeFileString(configPath, JSON.stringify(config), {
    mode: 0o600,
  });

  let snapshot = projection(job("initial", "initial"));

  yield* HttpServer.serveEffect(
    Effect.gen(function* readProjection() {
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (
        request.url !== `/api/orchestration/threads/${threadId}` ||
        request.headers.authorization !== "Bearer fixture"
      ) {
        return HttpServerResponse.empty({ status: 404 });
      }

      return yield* HttpServerResponse.json({ projection: snapshot });
    }).pipe(Effect.orDie)
  );

  const ledger = yield* Effect.acquireRelease(
    Effect.sync(() => openLedger(config)),
    (value) => Effect.sync(value.close)
  );

  const requests = yield* Queue.unbounded<string>();
  const aborts = yield* Queue.unbounded<string>();
  const hold = new Set<string>();

  yield* Effect.acquireRelease(
    serveDoor(config.stateDir, (request) => {
      if (Schema.is(Request.cases.Abort)(request)) {
        Queue.offerUnsafe(aborts, request.id);

        return SocketReply.cases.Accepted.make({});
      }

      const ready = !hold.has(request.id) && ledger.isSettled(request.id);

      if (!ready) {
        Queue.offerUnsafe(requests, request.id);
      }

      return ready ? SocketReply.cases.Ready.make({}) : undefined;
    }),
    (close) => Effect.sync(close)
  );

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const shim = Effect.gen(function* spawnShim() {
    const input = yield* Queue.unbounded<Uint8Array>();
    const frames = yield* Queue.unbounded<Frame>();

    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [new URL("../src/shim.ts", import.meta.url).pathname],
        {
          env: { T3CODE_THREAD_ID: threadId, T3_DOOR_CONFIG: configPath },
          stdin: Stream.fromQueue(input),
        }
      )
    );

    const seen: Frame[] = [];

    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect((line) => decode(line)),
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.forkScoped
    );

    const waitFor = (accepts: (frame: Frame) => boolean) =>
      Effect.gen(function* waitForFrame() {
        for (;;) {
          const frame = yield* Queue.take(frames);
          seen.push(frame);

          if (accepts(frame)) {
            return frame;
          }
        }
      }).pipe(Effect.timeout("4 seconds"));

    const command = (data: {
      id: string;
      type: string;
      message?: string;
      streamingBehavior?: string;
    }) =>
      Queue.offer(
        input,
        new TextEncoder().encode(`${JSON.stringify(data)}\n`)
      ).pipe(Effect.andThen(waitFor((frame) => frame.id === data.id)));

    return {
      command,
      errors: () =>
        seen.flatMap((frame) =>
          frame.message?.errorMessage === undefined
            ? []
            : [frame.message.errorMessage]
        ),
      outputs: () =>
        seen.flatMap((frame) =>
          frame.assistantMessageEvent === undefined
            ? []
            : [frame.assistantMessageEvent.content]
        ),
      prompt: (entry: Inbound) => {
        const frame = { id: entry.id, message: entry.text, type: "prompt" };

        return command(
          entry.kind === "follow-up"
            ? { ...frame, streamingBehavior: "steer" }
            : frame
        );
      },
      seen,
      settle: () => waitFor((frame) => frame.type === "agent_settled"),
    };
  });

  return {
    aborts,
    finish: (entry: Inbound, answer: string) => {
      ledger.acknowledge(entry.id, `pi-${entry.id}`);
      ledger.finish(
        entry.id,
        ReplySchema.cases.Complete.make({
          entryId: `answer-${entry.id}`,
          text: answer,
        })
      );
    },
    hold,
    ledger,
    requests,
    setProjection: (value: Snapshot) => {
      snapshot = value;
    },
    shim,
  };
});

const integration = <A, E>(
  test: (fixture: Effect.Success<typeof harness>) => Effect.Effect<A, E, Scope>
) =>
  harness.pipe(
    Effect.flatMap(test),
    Effect.scoped,
    Effect.provide([NodeHttpServer.layerTest, NodeServices.layer])
  );

it.live(
  "paired RPC refuses a reused native ID and a respawned run that already offered output",
  () =>
    integration((fixture) =>
      Effect.gen(function* verifyGuards() {
        const root = job("same-id", "original-run");
        fixture.setProjection(projection(root));
        const saved = "original answer";
        fixture.ledger.queue(root);
        fixture.finish(root, saved);

        yield* Effect.gen(function* firstProvider() {
          const shim = yield* fixture.shim;
          expect(yield* shim.prompt(root)).toMatchObject({
            data: { disposition: "started" },
            success: true,
          });
          expect(yield* shim.settle()).toMatchObject({ aborted: false });
          expect(shim.outputs()).toEqual([saved]);
        }).pipe(Effect.scoped);

        const shim = yield* fixture.shim;
        const reused = job(root.id, "different-run");
        fixture.setProjection(projection(reused));
        expect(yield* shim.prompt(reused)).toMatchObject({
          error:
            "This T3 message is already bound to its original run; continue with a new message",
          success: false,
        });
        expect(fixture.ledger.original(root.id)).toEqual(root);

        fixture.setProjection(projection(root));
        expect(yield* shim.prompt(root)).toMatchObject({
          error:
            "This run already offered output to T3; queue a new run to reconcile its delivery",
          success: false,
        });
        expect(shim.outputs()).toEqual([]);
      })
    )
);

it.live(
  "a delivery-carrying thread-send crosses the real projection read and queues its original text",
  () =>
    integration((fixture) =>
      Effect.gen(function* verifyThreadSend() {
        const senderThreadId = "mcp:sender-thread";
        const body = "Door check: please reply 'door check received'.";
        const row = { attachments: [], createdAt, streaming: false, threadId };

        const sent = {
          ...row,
          createdBy: "agent",
          creationSource: "mcp",
          delivery: {
            sender: { label: "Example Project · Planning" },
            wake: "now",
          },
          id: "message:mcp:request:thread-send:send",
          nodeId: "node:run:sent",
          role: "user",
          runId: "run:sent",
          senderThreadId,
          text: body,
          updatedAt: createdAt,
        };

        const earlier = {
          ...row,
          createdBy: "agent",
          creationSource: "provider",
          delivery: "async",
          id: "earlier-reply",
          role: "assistant",
          runId: "run:earlier",
          text: "earlier",
        };

        fixture.setProjection({
          messages: [earlier, sent],
          runs: [{ id: sent.runId, status: "running", userMessageId: sent.id }],
          thread: { id: threadId },
          turnItems: [
            {
              inputIntent: "turn_start",
              messageId: sent.id,
              runId: sent.runId,
              type: "user_message",
            },
          ],
        });

        const shim = yield* fixture.shim;

        expect(
          yield* shim.command({
            id: "prompt",
            message: `[T3 Code: the agent in T3 thread "${senderThreadId}" sent this message, not the user.]\nSender label: "Example Project · Planning"\n\n${body}`,
            streamingBehavior: "steer",
            type: "prompt",
          })
        ).toMatchObject({ data: { disposition: "started" }, success: true });

        const queued: Inbound = {
          createdAt,
          id: sent.id,
          kind: "root",
          runId: sent.runId,
          senderThreadId,
          text: body,
          threadId,
        };

        expect(fixture.ledger.original(sent.id)).toEqual(queued);
        fixture.finish(queued, "door check received");
        expect(yield* shim.settle()).toMatchObject({ aborted: false });
        expect(shim.outputs()).toEqual(["door check received"]);
      })
    )
);

it.live(
  "paired replies read SQLite after Ready, offer distinct native slots across notices and steers, and reject empty or oversized text",
  () =>
    integration((fixture) =>
      Effect.gen(function* verifyReplies() {
        const root = job("root", "run");
        const steer = job("steer", root.runId, "follow-up");
        const shim = yield* fixture.shim;
        const answer = "exact answer with \u2028 and \u2029 🧪";
        fixture.ledger.putNotice("notice", "previous message");
        fixture.setProjection(projection(root));
        expect(yield* shim.prompt(root)).toMatchObject({ success: true });
        expect(
          yield* Queue.take(fixture.requests).pipe(Effect.timeout("4 seconds"))
        ).toBe(root.id);

        fixture.setProjection(projection(root, steer));
        expect(yield* shim.prompt(steer)).toMatchObject({
          data: { disposition: "queued" },
          success: true,
        });
        fixture.finish(steer, answer);
        fixture.finish(root, answer);
        expect(yield* shim.settle()).toMatchObject({ aborted: false });
        const notice = "[T3 Code: queued · notice]\n\nprevious message";
        expect(shim.outputs()).toEqual([notice, answer, answer]);

        for (const frame of shim.seen.filter(
          (entry) => entry.assistantMessageEvent?.content === answer
        )) {
          expect(JSON.stringify(frame).split(answer)).toHaveLength(2);
        }

        const empty = job("empty", "empty-run");
        const prior = projection(root);

        const native = [notice, answer, answer].map((value, index) => ({
          attachments: [],
          createdAt,
          createdBy: "provider",
          creationSource: "provider",
          id: `native-${index}`,
          role: "assistant",
          runId: root.runId,
          streaming: false,
          text: value,
          threadId,
        }));

        fixture.setProjection({
          ...projection(empty),
          messages: [...projection(empty).messages, ...native],
          runs: [
            ...projection(empty).runs,
            ...prior.runs.map((run) => ({ ...run, status: "completed" })),
          ],
          turnItems: native.map((message, index) => ({
            messageId: message.id,
            nativeItemRef: { nativeId: `native:m${index + 1}:c0` },
            providerTurnId: "native",
            runId: root.runId,
            type: "assistant_message",
          })),
        });
        fixture.ledger.queue(empty);
        fixture.finish(empty, "");
        expect(yield* shim.prompt(empty)).toMatchObject({ success: true });
        yield* shim.settle();
        expect(shim.errors()).toEqual([
          "Switchboard completed the turn without an assistant text reply",
        ]);
        expect(shim.outputs()).toEqual([notice, answer, answer]);

        const oversize = job("oversize", "oversize-run");
        fixture.setProjection(projection(oversize));
        fixture.ledger.queue(oversize);
        fixture.finish(
          oversize,
          "\u0000".repeat(Math.ceil(maxStoredReplyBytes / 6))
        );
        expect(fixture.ledger.reply(oversize.id)).toEqual(
          ReplySchema.cases.TooLarge.make({})
        );
        expect(yield* shim.prompt(oversize)).toMatchObject({ success: true });
        yield* shim.settle();
        expect(shim.errors()).toEqual([
          "Switchboard completed the turn without an assistant text reply",
          replySizeError,
        ]);
        expect(shim.outputs()).toEqual([notice, answer, answer]);
      })
    )
);

it.live(
  "paired abort writes terminal outcomes and settles while the Result socket is still waiting",
  () =>
    integration((fixture) =>
      Effect.gen(function* verifyAbort() {
        const root = job("abort-root", "aborting");
        const steer = job("abort-steer", root.runId, "follow-up");
        const shim = yield* fixture.shim;
        fixture.hold.add(root.id);
        fixture.setProjection(projection(root));
        expect(yield* shim.prompt(root)).toMatchObject({ success: true });
        expect(
          yield* Queue.take(fixture.requests).pipe(Effect.timeout("4 seconds"))
        ).toBe(root.id);
        fixture.setProjection(projection(root, steer));
        expect(yield* shim.prompt(steer)).toMatchObject({ success: true });
        expect(
          yield* shim.command({ id: "abort", type: "abort" })
        ).toMatchObject({ success: true });

        const settled =
          shim.seen.find((frame) => frame.type === "agent_settled") ??
          (yield* shim.settle());

        expect(settled).toMatchObject({ aborted: true });
        expect(
          shim.seen.filter((frame) => frame.type === "agent_end")
        ).toHaveLength(1);
        expect(shim.outputs()).toEqual([]);

        const aborted = yield* Effect.all(
          [Queue.take(fixture.aborts), Queue.take(fixture.aborts)],
          { concurrency: 1 }
        ).pipe(Effect.timeout("4 seconds"));

        expect(aborted.toSorted()).toEqual([root.id, steer.id]);
        fixture.ledger.recover();
        expect(fixture.ledger.reply(root.id)).toEqual(
          ReplySchema.cases.Interrupted.make({})
        );
        expect(fixture.ledger.reply(steer.id)).toEqual(
          ReplySchema.cases.Interrupted.make({})
        );
        expect(fixture.ledger.claim()).toBeUndefined();
      })
    )
);
