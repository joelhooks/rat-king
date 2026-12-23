import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Turn } from "@rat-king/lexicon/turns";
import type { TurnValue } from "@rat-king/lexicon/turns";
import { LexiconRecord } from "@rat-king/ratking-client/payload";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { expect, vi } from "vitest";

import { asPiExtension, ratkingExtension } from "../src/extension.ts";
import { turnInbox } from "../src/wake-record.ts";
import { harness } from "./harness.ts";

const MAX_RETRIES = 2;

const RETRYABLE = "overloaded_error: try again";

type Outcome = Pick<AssistantMessage, "errorMessage" | "stopReason">;

const Mode = Schema.Literals(["steer", "followUp"]);

const Final = Schema.Literals(["stop", "blocked", "length", "exhausted"]);

const outcomes: Record<typeof Final.Type, Outcome> = {
  blocked: { errorMessage: "Request blocked.", stopReason: "error" },
  exhausted: { errorMessage: RETRYABLE, stopReason: "error" },
  length: { stopReason: "length" },
  stop: { stopReason: "stop" },
};

const answer = (outcome: Outcome) => {
  const message: AssistantMessage = {
    api: "openai-completions",
    content: [{ text: "fixture", type: "text" }],
    model: "fixture",
    provider: "openai",
    role: "assistant",
    timestamp: 1,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
    ...outcome,
  };

  const stream = createAssistantMessageEventStream();

  if (message.stopReason === "error") {
    stream.push({ error: message, reason: "error", type: "error" });
  } else {
    stream.push({
      message,
      reason: message.stopReason === "length" ? "length" : "stop",
      type: "done",
    });
  }

  return stream;
};

const startWorker = (
  baseDelayMs: number,
  overflow: "off" | "compacts" | "cancels" = "off"
) =>
  Effect.gen(function* worker() {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const live = yield* Deferred.make<boolean>();
    const records: TurnValue[] = [];
    const self = { did: "did:web:worker.invalid", name: "fleet/worker" };

    const extension = ratkingExtension({
      facts: (session) =>
        Effect.succeed({
          alive: () => true,
          env: Option.some(self.name),
          owner: Option.some("fleet/desk"),
          pane: Option.none(),
          pid: 1,
          session,
        }),
      layer: Layer.merge(
        harness(
          cwd,
          HttpClient.make(() => Effect.die("Unexpected request")),
          [],
          { turnRecords: true }
        ),
        Layer.mock(RatKing, {
          run: (facts) =>
            Effect.sync(() => {
              facts.onState?.(
                ReaderState.Live({
                  ...self,
                  expiresAt: "2030-01-01T00:00:00Z",
                  generation: 1,
                })
              );
            }),
          send: (to, body) =>
            Effect.gen(function* send() {
              const record = yield* Schema.decodeUnknownEffect(Turn)(body).pipe(
                Effect.orDie
              );

              records.push(record);

              if (record.state === "idle") {
                yield* Deferred.succeed(live, true);
              }

              return { did: "did:web:desk.invalid", id: "id", seq: 1, to };
            }),
          status: Effect.succeed({
            endpoint: "https://mailbox.invalid",
            openAsks: 0,
            quarantine: { count: 0, latest: Option.none() },
            reader: ReaderState.Starting({ reason: "test" }),
            self: Option.some(self),
          }),
        })
      ),
      tool: Effect.succeed("ratking"),
    });

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: overflow !== "off",
        keepRecentTokens: 1,
        reserveTokens: 0,
      },
      retry: { baseDelayMs, enabled: true, maxRetries: MAX_RETRIES },
    });

    const loader = new DefaultResourceLoader({
      agentDir: cwd,
      cwd,
      extensionFactories: [
        asPiExtension(extension),
        (pi) => {
          pi.on("session_before_compact", ({ preparation }) =>
            overflow === "compacts"
              ? {
                  compaction: {
                    firstKeptEntryId: preparation.firstKeptEntryId,
                    summary: "earlier work",
                    tokensBefore: preparation.tokensBefore,
                  },
                }
              : { cancel: true }
          );
        },
      ],
      noContextFiles: true,
      noPromptTemplates: true,
      noSkills: true,
      noThemes: true,
      settingsManager,
    });

    yield* Effect.promise(loader.reload.bind(loader, {}));

    const { session } = yield* Effect.promise(
      createAgentSession.bind(undefined, {
        agentDir: cwd,
        cwd,
        model: {
          api: "openai-completions",
          baseUrl: "",
          contextWindow: 16_384,
          cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
          id: "fixture",
          input: ["text"],
          maxTokens: 1024,
          name: "Fixture",
          provider: "openai",
          reasoning: false,
        },
        noTools: "builtin",
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager,
      })
    );

    const quit = Effect.promise(
      session.extensionRunner.emit.bind(session.extensionRunner, {
        reason: "quit",
        type: "session_shutdown",
      })
    );

    yield* Effect.addFinalizer(() =>
      quit.pipe(Effect.ensuring(Effect.sync(session.dispose.bind(session))))
    );
    yield* Effect.promise(
      session.bindExtensions.bind(session, { mode: "tui" })
    );
    yield* Deferred.await(live);

    vi.spyOn(session.modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
    delete session.agent.getApiKey;
    delete session.agent.prepareRequest;

    const queueMail = (deliverAs: typeof Mode.Type) => {
      void session.sendCustomMessage(
        { content: "fyi", customType: "mail", details: {}, display: true },
        { deliverAs, triggerTurn: true }
      );
    };

    return {
      prompt: Effect.promise(session.prompt.bind(session, "work", {})),
      queueMail,
      quit,
      records,
      session,
    };
  });

const deskWakes = (records: readonly TurnValue[]) => {
  const wakes: string[] = [];

  const inbox = turnInbox(
    {
      consume: () => {},
      take: ({ content }) => {
        wakes.push(content);
      },
    },
    () => "fleet/desk"
  );

  for (const [index, record] of records.entries()) {
    inbox.heard(record.agent);
    inbox.receive(
      {
        did: "did:web:worker.invalid",
        from: record.agent,
        id: `r${index}`,
        record: Schema.decodeUnknownSync(LexiconRecord)(record),
        replyTo: Option.none(),
        verified: true,
      },
      false
    );
  }

  return wakes;
};

const states = (records: readonly TurnValue[]) =>
  records.map(({ state, turnId }) => `${state}:${turnId.split(":").at(-1)}`);

it.live.prop(
  "the installed Pi's retries stay one turn: the desk gets the settled outcome, and one wake if it failed",
  [Schema.Literals([0, 1, 2]), Final],
  ([retries, final]) =>
    Effect.gen(function* retryStorm() {
      const worker = yield* startWorker(1);
      const failures = final === "exhausted" ? MAX_RETRIES : retries;
      let attempts = 0;

      worker.session.agent.streamFunction = () => {
        attempts += 1;

        return answer(
          attempts > failures ? outcomes[final] : outcomes.exhausted
        );
      };

      yield* worker.prompt;

      const { errorMessage, stopReason } = outcomes[final];

      const reason = `${stopReason}: ${errorMessage ?? "the reply hit the output limit"}`;

      expect(attempts).toBe(failures + 1);
      expect(states(worker.records)).toEqual([
        "idle:0",
        "working:1",
        final === "stop" ? "done:1" : "blocked:1",
      ]);
      expect(deskWakes(worker.records)).toEqual(
        final === "stop" ? [] : [`turn · fleet/worker · blocked · ${reason}`]
      );

      worker.session.agent.streamFunction = () => answer(outcomes.stop);
      yield* worker.prompt;
      expect(states(worker.records).slice(3)).toEqual(["working:2", "done:2"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.timeout("8 seconds")
    ),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

it.live(
  "during retry backoff, a person's stop stays quiet, and a quit reports the failure once in Pi 1.3's order and in 1.9's",
  () =>
    Effect.forEach(
      ["stop", "quit", "abort then quit"] as const,
      (ending) =>
        Effect.gen(function* interruptedBackoff() {
          const worker = yield* startWorker(60_000);

          worker.session.agent.streamFunction = () =>
            answer(outcomes.exhausted);

          const run = yield* worker.prompt.pipe(Effect.forkScoped);
          yield* Effect.sync(() => worker.session.isRetrying).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("5 millis"),
              until: (retrying) => retrying,
            })
          );
          expect(states(worker.records)).toEqual(["idle:0", "working:1"]);

          if (ending === "quit") {
            yield* worker.quit;
          }

          yield* Effect.promise(worker.session.abort.bind(worker.session));
          yield* Fiber.join(run);

          if (ending === "abort then quit") {
            yield* worker.quit;
          }

          yield* Effect.sync(() => worker.records.length).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("20 millis"),
              until: (sent) => sent === 3,
            })
          );

          expect(states(worker.records)).toEqual([
            "idle:0",
            "working:1",
            ending === "stop" ? "done:1" : "blocked:1",
          ]);
          expect(deskWakes(worker.records)).toEqual(
            ending === "stop"
              ? []
              : [`turn · fleet/worker · blocked · error: ${RETRYABLE}`]
          );
        }).pipe(Effect.scoped),
      { concurrency: "unbounded", discard: true }
    ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
  30_000
);

it.live.prop(
  "mail queued behind a failure starts a new turn after the failure is reported, and mail that joins a retry does not",
  [Schema.Literals([0, 1, 2]), Schema.Literals([0, 1, 2]), Final, Mode],
  ([retries, mailed, final, mode]) =>
    Effect.gen(function* queuedMail() {
      const worker = yield* startWorker(1);
      const failures = final === "exhausted" ? MAX_RETRIES : retries;
      const mailedAt = Math.min(mailed, failures);
      let attempts = 0;

      worker.session.agent.streamFunction = () => {
        const attempt = attempts;
        attempts += 1;

        if (attempt === mailedAt) {
          worker.queueMail(mode);
        }

        if (attempt < failures) {
          return answer(outcomes.exhausted);
        }

        return answer(attempt === failures ? outcomes[final] : outcomes.stop);
      };

      yield* worker.prompt;

      const waiting = mailedAt === failures || mode === "followUp";
      const failed = final !== "stop";

      expect(attempts).toBe(failures + (waiting ? 2 : 1));
      expect(states(worker.records)).toEqual([
        "idle:0",
        "working:1",
        failed ? "blocked:1" : "done:1",
        ...(failed && waiting ? ["working:2", "done:2"] : []),
      ]);
      expect(deskWakes(worker.records)).toHaveLength(failed ? 1 : 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.timeout("8 seconds")
    ),
  { arbitrary: { runs: 24 }, timeout: 90_000 }
);

it.live.prop(
  "an overflow that Pi compacts and retries stays one turn, and one it cannot compact is reported before the mail behind it",
  [Schema.Literals(["compacts", "cancels"]), Mode],
  ([overflow, mode]) =>
    Effect.gen(function* overflowRecovery() {
      const worker = yield* startWorker(1, overflow);
      let attempts = 0;

      worker.session.agent.streamFunction = () => {
        attempts += 1;

        if (attempts !== 2) {
          return answer(outcomes.stop);
        }

        worker.queueMail(mode);

        return answer({
          errorMessage: "prompt is too long: 200001 tokens > 200000 maximum",
          stopReason: "error",
        });
      };

      yield* worker.prompt;
      yield* worker.prompt;

      expect(states(worker.records).slice(3)).toEqual(
        overflow === "compacts"
          ? ["working:2", "done:2"]
          : ["working:2", "blocked:2", "working:3", "done:3"]
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.timeout("8 seconds")
    ),
  { arbitrary: { runs: 24 }, timeout: 60_000 }
);
