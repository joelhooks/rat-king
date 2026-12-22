import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { Id, InboundSchema } from "./contract.ts";
import type { DoorConfig, Inbound } from "./contract.ts";
import { threadSendPrompt } from "./sender-note.ts";

const MessageSchema = Schema.Struct({
  attachments: Schema.Array(Schema.Unknown),
  context: Schema.optionalKey(
    Schema.Struct({ guest: Schema.optionalKey(Schema.Unknown) })
  ),
  createdAt: Schema.String,
  createdBy: Schema.String,
  creationSource: Schema.String,
  delegatedCompletion: Schema.optionalKey(Schema.Unknown),
  delivery: Schema.optionalKey(Schema.Unknown),
  id: Schema.String,
  idleCompaction: Schema.optionalKey(Schema.Unknown),
  linkedSender: Schema.optionalKey(Schema.Unknown),
  notification: Schema.optionalKey(Schema.Unknown),
  role: Schema.String,
  runId: Schema.NullOr(Schema.String),
  scheduledTaskId: Schema.optionalKey(Schema.String),
  senderThreadId: Schema.optionalKey(Schema.String),
  streaming: Schema.Boolean,
  text: Schema.String,
  threadId: Schema.String,
  workflowScript: Schema.optionalKey(Schema.Boolean),
});

type Message = typeof MessageSchema.Type;

const Projection = Schema.Struct({
  projection: Schema.Struct({
    messages: Schema.Array(MessageSchema),
    runs: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        status: Schema.String,
        userMessageId: Schema.String,
      })
    ),
    thread: Schema.Struct({ id: Schema.String }),
    turnItems: Schema.Array(
      Schema.Struct({
        inputIntent: Schema.optionalKey(Schema.String),
        messageId: Schema.optionalKey(Schema.String),
        nativeItemRef: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({ nativeId: Schema.NullOr(Schema.String) })
          )
        ),
        providerTurnId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        runId: Schema.NullOr(Schema.String),
        type: Schema.String,
      })
    ),
  }),
});

export type Snapshot = typeof Projection.Type.projection;

export interface OutboxItem {
  readonly id: string;
  readonly text: string;
  readonly runId: string | null;
}

export class DoorFailure extends Schema.TaggedError<
  DoorFailure,
  { readonly brand: unique symbol }
>()("DoorFailure", {
  reason: Schema.String,
}) {}

export interface AppView {
  readonly followMessages: () => Effect.Effect<Snapshot, DoorFailure>;
  readonly readMessage: (snapshot: Snapshot, id: string) => Message | undefined;
}

export interface T3Adapter extends AppView {
  readonly postAssistantText: (text: string) => void;
  readonly postNotice: (item: OutboxItem) => void;
}

export const localView = (config: DoorConfig, token: () => string): AppView => {
  const origin = new URL(config.t3Origin);

  if (
    origin.protocol !== "http:" ||
    origin.hostname !== "127.0.0.1" ||
    origin.origin !== config.t3Origin
  ) {
    throw new DoorFailure({
      reason: "T3 read endpoint must be a plain loopback HTTP origin",
    });
  }

  const url = new URL(
    `/api/orchestration/threads/${encodeURIComponent(config.threadId)}`,
    origin
  );

  return {
    followMessages: () =>
      Effect.gen(function* followMessages() {
        const bearer = yield* Effect.try({
          catch: () =>
            new DoorFailure({
              reason: "Could not read the T3 bearer token file",
            }),
          try: token,
        });

        const response = yield* HttpClient.get(url, {
          headers: {
            authorization: `Bearer ${bearer}`,
            "x-t3-orchestration-protocol": "2",
          },
        }).pipe(
          Effect.mapError(
            () => new DoorFailure({ reason: "T3 thread read failed" })
          )
        );

        if (response.status !== 200) {
          return yield* new DoorFailure({
            reason: `T3 thread read returned HTTP ${response.status}`,
          });
        }

        const data = yield* response.json.pipe(
          Effect.mapError(
            () => new DoorFailure({ reason: "T3 thread read was not JSON" })
          )
        );

        const { projection } = yield* Schema.decodeUnknownEffect(Projection)(
          data
        ).pipe(
          Effect.mapError(
            () =>
              new DoorFailure({ reason: "Unrecognized T3 thread projection" })
          )
        );

        if (projection.thread.id !== config.threadId) {
          return yield* new DoorFailure({
            reason: "T3 projection returned a different thread",
          });
        }

        return projection;
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
        }),
        Effect.provide(FetchHttpClient.layer),
        Effect.timeoutOrElse({
          duration: "4 seconds",
          orElse: () =>
            Effect.fail(
              new DoorFailure({ reason: "T3 thread read timed out" })
            ),
        })
      ),
    readMessage: (snapshot, id) =>
      snapshot.messages.find((message) => message.id === id),
  };
};

export const normalClient = (message: Message): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.idleCompaction === undefined &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.workflowScript !== true;

export const agentThreadSend = (message: Message): boolean =>
  message.role === "user" &&
  message.createdBy === "agent" &&
  message.creationSource === "mcp" &&
  message.senderThreadId !== undefined &&
  Schema.is(Id)(message.senderThreadId) &&
  message.senderThreadId !== message.threadId &&
  message.attachments.length === 0 &&
  message.linkedSender === undefined &&
  message.idleCompaction === undefined &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.workflowScript !== true;

export const admitted = (message: Message): boolean =>
  normalClient(message) || agentThreadSend(message);

const promptText = (message: Message): string | undefined => {
  const { senderThreadId } = message;

  return agentThreadSend(message) && senderThreadId !== undefined
    ? threadSendPrompt({
        delivery: message.delivery,
        senderThreadId,
        text: message.text,
      })
    : message.text;
};

const relayableText = (
  message: Message,
  input: {
    readonly threadId: string;
    readonly notBefore: string;
    readonly rpcText: string;
  },
  runId: string
): boolean =>
  message.threadId === input.threadId &&
  message.runId === runId &&
  admitted(message) &&
  Number.isFinite(Date.parse(message.createdAt)) &&
  Date.parse(message.createdAt) >= Date.parse(input.notBefore) &&
  message.attachments.length === 0 &&
  promptText(message) === input.rpcText;

export const runFinal = (status: string): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

export const outputs = (snapshot: Snapshot, runId: string) =>
  snapshot.messages.filter(
    (message) =>
      message.runId === runId &&
      message.role === "assistant" &&
      !message.streaming
  );

export const replyAt = (
  snapshot: Snapshot,
  runId: string,
  slot: number
): Message | undefined => {
  const items = snapshot.turnItems.filter(
    (item) =>
      item.type === "assistant_message" &&
      item.runId === runId &&
      item.providerTurnId !== undefined &&
      item.providerTurnId !== null &&
      item.nativeItemRef?.nativeId === `${item.providerTurnId}:m${slot}:c0`
  );

  return items.length === 1
    ? outputs(snapshot, runId).find(
        (message) => message.id === items[0]?.messageId
      )
    : undefined;
};

export const matchDispatch = (
  view: AppView,
  snapshot: Snapshot,
  input: {
    readonly threadId: string;
    readonly notBefore: string;
    readonly activeRunId: string | undefined;
    readonly consumed: (id: string) => boolean;
    readonly rpcText: string;
  }
): Effect.Effect<Inbound, DoorFailure> =>
  Effect.gen(function* correlateDispatch() {
    const runs = snapshot.runs.filter((run) => run.status === "running");
    const [run] = runs;

    if (
      runs.length !== 1 ||
      run === undefined ||
      snapshot.thread.id !== input.threadId
    ) {
      return yield* new DoorFailure({
        reason: "No unique running T3 run for the configured thread",
      });
    }

    const steers = snapshot.turnItems.filter(
      (item) =>
        item.runId === run.id &&
        item.type === "user_message" &&
        (item.inputIntent === "steer" ||
          item.inputIntent === "promoted_queued_to_steer") &&
        item.messageId !== undefined &&
        !input.consumed(item.messageId)
    );

    const followUp = input.activeRunId === run.id;

    if (
      (followUp && steers.length !== 1) ||
      (!followUp && steers.length !== 0)
    ) {
      return yield* new DoorFailure({
        reason: "Cannot uniquely associate this T3 prompt; queue a new run",
      });
    }

    const id = followUp ? steers[0]?.messageId : run.userMessageId;

    const message =
      id === undefined ? undefined : view.readMessage(snapshot, id);

    if (message === undefined || !relayableText(message, input, run.id)) {
      return yield* new DoorFailure({
        reason:
          "T3 did not supply an eligible, byte-identical text message for this dispatch",
      });
    }

    const identity: Omit<Inbound, "senderThreadId"> = {
      createdAt: message.createdAt,
      id: message.id,
      kind: followUp ? "follow-up" : "root",
      runId: run.id,
      text: message.text,
      threadId: message.threadId,
    };

    const senderThreadId = agentThreadSend(message)
      ? message.senderThreadId
      : undefined;

    return yield* Schema.decodeEffect(InboundSchema)(
      senderThreadId === undefined ? identity : { ...identity, senderThreadId }
    ).pipe(
      Effect.mapError(
        () => new DoorFailure({ reason: "Invalid T3 dispatch identity" })
      )
    );
  });
