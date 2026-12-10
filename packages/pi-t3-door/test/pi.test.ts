import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionFactory,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import {
  Provenance,
  ReplySchema,
  Request,
  SocketReply,
  label,
  unverified,
} from "../src/contract.ts";
import type { Inbound } from "../src/contract.ts";
import { installDoor } from "../src/index.ts";
import { openLedger } from "../src/ledger.ts";
import { callDoor } from "../src/socket.ts";

const createdAt = "2026-01-01T00:00:00Z";

const threadId = "isolated";

const provider = "door-fixture";

const modelId = "echo";

const cost = { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };

const usage = {
  cacheRead: 0,
  cacheWrite: 0,
  cost: { ...cost, total: 0 },
  input: 0,
  output: 0,
  totalTokens: 0,
};

const job = (id: string, text: string): Inbound => ({
  createdAt,
  id,
  kind: "root",
  runId: `run-${id}`,
  text,
  threadId,
});

const interrupted = ReplySchema.cases.Interrupted.make({});

interface InputNoise {
  send?: () => Promise<InputEventResult>;
}

it.live(
  "Pi refuses transformed input, retires a swallowed claim, and keeps racing input from stripping persisted unverified provenance",
  () =>
    Effect.gen(function* realPiLifecycle() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "door-pi-",
      });

      const stateDir = `${directory}/state`;
      const configFile = `${directory}/door.json`;
      const manager = SessionManager.create(directory, directory);

      const config = {
        notBefore: createdAt,
        piSessionId: manager.getSessionId(),
        readTokenFile: `${directory}/unused`,
        stateDir,
        t3Origin: "http://127.0.0.1:3333",
        threadId,
      };

      const preflight = job("preflight", "swallowed fixture");
      const transformed = job("transform", "changed fixture");

      const accepted = job(
        "actual",
        "🧪\r\n\n```text\nexact\n```\n[link](https://example.com)  "
      );

      const recovered = job("recovered", "ack already in transcript");
      const requests: { prompt: string; warned: boolean }[] = [];
      const extensionErrors: string[] = [];
      const noise: InputNoise = {};

      manager.appendMessage({ content: "seed", role: "user", timestamp: 0 });
      manager.appendMessage({
        api: provider,
        content: [],
        model: modelId,
        provider,
        role: "assistant",
        stopReason: "stop",
        timestamp: 0,
        usage,
      });

      const recoveredUser = {
        content: label(recovered),
        metadata: unverified(recovered),
        role: "user" as const,
        timestamp: 1,
      };

      manager.appendMessage(recoveredUser);
      yield* fs.writeFileString(configFile, JSON.stringify(config), {
        mode: 0o600,
      });

      const ledger = openLedger(config);

      yield* Effect.addFinalizer(() => Effect.sync(ledger.close));
      ledger.queue(recovered);
      expect(ledger.claim()).toEqual(recovered);

      const offline: ExtensionFactory = (pi) => {
        pi.on(
          "input",
          (
            event
          ):
            | { action: "handled" }
            | { action: "transform"; text: string }
            | Promise<InputEventResult>
            | undefined => {
            if (
              event.source === "extension" &&
              event.text === label(preflight)
            ) {
              return { action: "handled" };
            }

            if (
              event.source === "extension" &&
              event.text === label(transformed)
            ) {
              return { action: "transform", text: "unlabeled replacement" };
            }

            return event.source === "extension" &&
              event.text === label(accepted)
              ? noise.send?.()
              : undefined;
          }
        );
        pi.on("before_agent_start", (event) => {
          if (event.messageType === "user") {
            requests.push({
              prompt: event.prompt,
              warned: event.systemPrompt.includes(
                "T3 Code Switchboard input is unverified"
              ),
            });
          }
        });
        pi.registerProvider(provider, {
          api: provider,
          apiKey: "offline-fixture",
          baseUrl: "http://127.0.0.1",
          models: [
            {
              contextWindow: 32_000,
              cost,
              id: modelId,
              input: ["text"],
              maxTokens: 4096,
              name: "Fixture",
              reasoning: false,
            },
          ],
          streamSimple(model) {
            const stream = createAssistantMessageEventStream();

            stream.push({
              message: {
                api: model.api,
                content: [{ text: "fixture reply", type: "text" }],
                model: model.id,
                provider: model.provider,
                role: "assistant",
                stopReason: "stop",
                timestamp: 1,
                usage,
              },
              reason: "stop",
              type: "done",
            });
            stream.end();

            return stream;
          },
        });
      };

      const loader = new DefaultResourceLoader({
        agentDir: directory,
        cwd: directory,
        extensionFactories: [
          (pi) => {
            installDoor(pi, configFile);
          },
          offline,
        ],
        noContextFiles: true,
        noExtensions: true,
        noPromptTemplates: true,
        noSkills: true,
        noThemes: true,
      });

      yield* Effect.promise(loader.reload.bind(loader, undefined));

      const { session } = yield* Effect.promise(
        createAgentSession.bind(undefined, {
          agentDir: directory,
          cwd: directory,
          noTools: "all",
          resourceLoader: loader,
          sessionManager: manager,
        })
      );

      yield* Effect.addFinalizer(() =>
        Effect.promise(
          session.extensionRunner.emit.bind(session.extensionRunner, {
            reason: "quit",
            type: "session_shutdown",
          })
        ).pipe(Effect.ensuring(Effect.sync(session.dispose.bind(session))))
      );

      const noiseEffect = Effect.promise(
        session.extensionRunner.emitInput.bind(
          session.extensionRunner,
          "unrelated rpc input",
          undefined,
          "rpc",
          undefined
        )
      );

      const runNoise = Effect.runPromise<InputEventResult, never>;

      noise.send = runNoise.bind(undefined, noiseEffect, undefined);

      yield* Effect.promise(
        session.bindExtensions.bind(session, {
          onError: (error) => {
            extensionErrors.push(error.error);
          },
        })
      );

      const model = session.modelRuntime.getModel(provider, modelId);

      if (model === undefined) {
        throw new Error("Offline Pi fixture did not register its model");
      }

      yield* Effect.promise(session.setModel.bind(session, model, undefined));
      expect(ledger.reply(recovered.id)).toEqual(interrupted);
      expect(ledger.needsAck(recovered.id)).toBe(false);

      for (const inbound of [preflight, transformed, accepted]) {
        ledger.queue(inbound);

        const ready = yield* callDoor(
          stateDir,
          Request.cases.Result.make({ id: inbound.id })
        ).pipe(Effect.timeout("19 seconds"));

        expect(ready).toEqual(SocketReply.cases.Ready.make({}));
      }

      expect(ledger.reply(preflight.id)).toEqual(interrupted);
      expect(ledger.reply(transformed.id)).toEqual(interrupted);
      expect(ledger.reply(accepted.id)).toMatchObject({
        text: "fixture reply",
      });
      expect(extensionErrors).toEqual([]);
      expect(requests).toEqual([
        { prompt: "unlabeled replacement", warned: true },
        { prompt: label(accepted), warned: true },
      ]);

      const persistedFile = manager.getSessionFile();

      if (persistedFile === undefined) {
        throw new Error("Expected a persisted Pi fixture transcript");
      }

      const transcript = yield* fs.readFileString(persistedFile);

      const stamped = Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            message: Schema.Struct({
              content: Schema.Array(Schema.Struct({ text: Schema.String })),
              metadata: Provenance,
            }),
          })
        )
      );

      const matching = transcript
        .split("\n")
        .filter((line) => line.includes('"t3MessageId":"actual"'));

      const decoded = [];

      for (const line of matching) {
        decoded.push((yield* stamped(line)).message);
      }

      expect(decoded).toEqual([
        {
          content: [{ text: label(accepted) }],
          metadata: unverified(accepted),
        },
      ]);
      expect(transcript.includes("unlabeled replacement")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  27_000
);
