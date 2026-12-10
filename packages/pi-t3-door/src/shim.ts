#!/usr/bin/env node

import { Clock, Effect, Fiber, Schema, Stream } from "effect";

import { DoorFailure, localView, matchDispatch } from "./adapter.ts";
import type { T3Adapter } from "./adapter.ts";
import {
  ReplySchema,
  Request,
  SocketReply,
  replySizeError,
} from "./contract.ts";
import type { DoorConfig, Inbound } from "./contract.ts";
import { nativeSessionFile, readPrivate } from "./host.ts";
import { loadConfig, openLedger } from "./ledger.ts";
import type { Ledger } from "./ledger.ts";
import { callDoor } from "./socket.ts";

const model = {
  contextWindow: 32_000,
  id: "switchboard",
  maxTokens: 4096,
  name: "Switchboard",
  provider: "t3-door",
};

const Command = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  images: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  message: Schema.optionalKey(Schema.String),
  streamingBehavior: Schema.optionalKey(Schema.String),
  type: Schema.String,
});

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Command));

type RpcData = Schema.Json;

type RpcFrame = { readonly type: string } & Readonly<
  Record<string, RpcData | undefined>
>;

const emit = (message: RpcFrame): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const assistant = (text: string): void => {
  const message = {
    content: [],
    model: model.id,
    provider: model.provider,
    role: "assistant",
    stopReason: "stop",
    timestamp: Effect.runSync(Clock.currentTimeMillis),
  };

  emit({ message, type: "message_start" });
  emit({
    assistantMessageEvent: {
      content: text,
      contentIndex: 0,
      partial: message,
      type: "text_end",
    },
    message,
    type: "message_update",
  });
  emit({
    message: { ...message, content: [{ text, type: "text" }] },
    type: "message_end",
  });
};

interface Transport {
  readonly config: DoorConfig;
  readonly ledger: Ledger;
  readonly adapter: T3Adapter;
  readonly nativeFile: string;
}

interface ActiveRun {
  readonly id: string;
  readonly jobs: Inbound[];
  aborted: boolean;
  delivery?: Fiber.Fiber<void>;
  slot: number;
}

const checked = <A>(work: () => A) =>
  Effect.try({
    catch: (error) =>
      Schema.is(DoorFailure)(error)
        ? error
        : new DoorFailure({
            reason: "Switchboard bridge cannot read or update its local state",
          }),
    try: work,
  });

const inventory: ReadonlyMap<string, RpcData> = new Map<string, RpcData>([
  ["get_available_models", { models: [model] }],
  ["get_commands", { commands: [] }],
  ["get_entries", { entries: [], leafId: null }],
  ["get_messages", { messages: [] }],
  ["get_session_stats", { tokens: { total: 0 } }],
  ["set_session_name", {}],
  ["set_thinking_level", {}],
  ["set_model", model],
]);

const rpcSession = (
  threadId: string | undefined,
  configPath: string | undefined
) => {
  let transport: Transport | undefined;
  let active: ActiveRun | undefined;

  const pairedTransport = (): Transport => {
    if (transport !== undefined) {
      return transport;
    }

    if (configPath === undefined || threadId === undefined) {
      throw new DoorFailure({
        reason: "Switchboard Pi provider is not paired with a T3 thread",
      });
    }

    const config = loadConfig(configPath);

    if (threadId !== config.threadId) {
      throw new DoorFailure({
        reason: "Switchboard Pi provider refuses this thread",
      });
    }

    const nativeFile = nativeSessionFile(config.stateDir);

    const view = localView(config, () =>
      readPrivate(config.readTokenFile).trim()
    );

    const ledger = openLedger(config);

    transport = {
      adapter: {
        ...view,
        postAssistantText: assistant,
        postNotice: (item) => {
          assistant(item.text);
        },
      },
      config,
      ledger,
      nativeFile,
    };

    return transport;
  };

  const getReply = (link: Transport, id: string) =>
    Effect.gen(function* readReply() {
      const saved = yield* checked(() => link.ledger.reply(id));

      if (saved !== undefined) {
        return saved;
      }

      const response = yield* callDoor(
        link.config.stateDir,
        Request.cases.Result.make({ id })
      );

      const settled = yield* checked(() => link.ledger.reply(id));

      if (
        !Schema.is(SocketReply.cases.Ready)(response) ||
        settled === undefined
      ) {
        return yield* new DoorFailure({
          reason: "Switchboard socket did not confirm a durable reply",
        });
      }

      return settled;
    });

  const runBridge = (link: Transport, run: ActiveRun) =>
    Effect.gen(function* deliverReplies() {
      for (const job of run.jobs) {
        const reply = yield* getReply(link, job.id);

        if (Schema.is(ReplySchema.cases.TooLarge)(reply)) {
          return yield* new DoorFailure({ reason: replySizeError });
        }

        if (!Schema.is(ReplySchema.cases.Complete)(reply)) {
          return yield* new DoorFailure({
            reason:
              "Switchboard delivery was interrupted; check the Pi session before retrying",
          });
        }

        if (reply.text.length === 0) {
          return yield* new DoorFailure({
            reason:
              "Switchboard completed the turn without an assistant text reply",
          });
        }

        yield* checked(() => {
          if (!run.aborted) {
            run.slot += 1;
            link.ledger.offerReply(job.id, run.id, run.slot);
            link.adapter.postAssistantText(reply.text);
          }
        });
      }

      return yield* Effect.void;
    }).pipe(
      Effect.match({
        onFailure: (error) => {
          if (!run.aborted) {
            emit({
              message: {
                content: [],
                errorMessage: error.reason,
                role: "assistant",
                stopReason: "error",
              },
              type: "message_end",
            });
          }
        },
        onSuccess: (value) => value,
      }),
      Effect.ensuring(
        Effect.sync(() => {
          active = undefined;
          emit({ messages: [], type: "agent_end" });
          emit({
            aborted: run.aborted,
            type: "agent_settled",
          });
        })
      )
    );

  const prompt = (command: typeof Command.Type, ok: (data: RpcData) => void) =>
    Effect.gen(function* deliverPrompt() {
      if (
        command.message === undefined ||
        (command.images?.length ?? 0) !== 0
      ) {
        return yield* new DoorFailure({
          reason: "Switchboard accepts text prompts only",
        });
      }

      if (
        command.streamingBehavior === undefined &&
        /^\/t3-service-tier(?:\s|$)/u.test(command.message)
      ) {
        ok({ disposition: "handled" });

        return yield* Effect.void;
      }

      const link = yield* checked(pairedTransport);
      const snapshot = yield* link.adapter.followMessages();

      const inbound = yield* matchDispatch(link.adapter, snapshot, {
        activeRunId: active?.id,
        consumed: link.ledger.seen,
        notBefore: link.config.notBefore,
        rpcText: command.message,
        threadId: link.config.threadId,
      });

      if (active !== undefined && inbound.kind === "root") {
        return yield* new DoorFailure({
          reason: "Another Switchboard run is still active",
        });
      }

      const original = yield* checked(() => link.ledger.original(inbound.id));

      if (original !== undefined && original.runId !== inbound.runId) {
        return yield* new DoorFailure({
          reason:
            "This T3 message is already bound to its original run; continue with a new message",
        });
      }

      if (
        active === undefined &&
        (yield* checked(() => link.ledger.hasOffer(inbound.runId)))
      ) {
        return yield* new DoorFailure({
          reason:
            "This run already offered output to T3; queue a new run to reconcile its delivery",
        });
      }

      yield* checked(() => {
        link.ledger.queue(inbound);
      });

      if (active !== undefined) {
        active.jobs.push(inbound);
        ok({ disposition: "queued" });
        emit({ message: { role: "user" }, type: "message_start" });

        return yield* Effect.void;
      }

      const run: ActiveRun = {
        aborted: false,
        id: inbound.runId,
        jobs: [inbound],
        slot: 0,
      };

      const notes = yield* checked(() =>
        link.ledger.prepareOutbox(snapshot, inbound.runId)
      );

      active = run;
      ok({ disposition: "started" });
      emit({ type: "agent_start" });

      for (const item of notes) {
        run.slot += 1;
        link.adapter.postNotice(item);
      }

      run.delivery = yield* Effect.forkDetach(runBridge(link, run));

      return yield* Effect.void;
    });

  const commandResult = (command: typeof Command.Type) => {
    const staticResponse = inventory.get(command.type);

    if (staticResponse !== undefined) {
      return staticResponse;
    }

    switch (command.type) {
      case "get_state": {
        const file =
          threadId === undefined ? "/dev/null" : pairedTransport().nativeFile;

        return {
          isCompacting: false,
          isStreaming: active !== undefined,
          model,
          pendingMessageCount: 0,
          sessionFile: file,
          sessionId: "t3-door",
          thinkingLevel: "off",
        };
      }

      case "new_session":
      case "switch_session": {
        pairedTransport();

        return { cancelled: false };
      }

      case "abort": {
        const run = active;
        const link = transport;

        if (run !== undefined && link !== undefined) {
          run.aborted = true;
          link.ledger.interrupt(run.jobs.map((job) => job.id));

          if (run.delivery !== undefined) {
            Effect.runFork(Fiber.interrupt(run.delivery));
          }

          for (const job of run.jobs) {
            Effect.runFork(
              callDoor(
                link.config.stateDir,
                Request.cases.Abort.make({ id: job.id })
              ).pipe(Effect.ignore)
            );
          }
        }

        return {};
      }

      default: {
        throw new DoorFailure({
          reason: `Switchboard text bridge does not support Pi RPC command ${command.type}`,
        });
      }
    }
  };

  return (command: typeof Command.Type): Effect.Effect<void> => {
    const { id, type } = command;

    const ok = (data: RpcData): void => {
      emit({ command: type, data, id, success: true, type: "response" });
    };

    const operation =
      type === "prompt"
        ? prompt(command, ok)
        : checked(() => commandResult(command)).pipe(Effect.map(ok));

    return operation.pipe(
      Effect.match({
        onFailure: (error) => {
          emit({
            command: type,
            error: error.reason,
            id,
            success: false,
            type: "response",
          });
        },
        onSuccess: (value) => value,
      })
    );
  };
};

const inputLines = () =>
  Stream.fromAsyncIterable<unknown, unknown>(
    process.stdin.setEncoding("utf-8"),
    (cause) => cause
  ).pipe(
    Stream.map((input) => Schema.decodeUnknownSync(Schema.String)(input)),
    Stream.mapAccum(
      () => "",
      (tail, input): readonly [string, readonly string[]] => {
        const parts = `${tail}${input}`.split("\n");
        const last = parts.pop() ?? "";

        return [last, parts];
      },
      { onHalt: (tail) => (tail === "" ? [] : [tail]) }
    )
  );

if (process.argv.includes("--version")) {
  process.stdout.write("1.8.0\n");
} else {
  const handle = rpcSession(
    process.env.T3CODE_THREAD_ID,
    process.env.T3_DOOR_CONFIG
  );

  await inputLines().pipe(
    Stream.runForEach((line) => {
      try {
        return handle(decode(line));
      } catch {
        emit({
          error: "Malformed Pi RPC command",
          success: false,
          type: "response",
        });

        return Effect.void;
      }
    }),
    Effect.runPromise
  );
}
