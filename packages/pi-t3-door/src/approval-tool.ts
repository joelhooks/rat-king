import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Effect, Option, Schema } from "effect";
import { Type } from "typebox";

import { SensitivitySchema } from "./approval.ts";
import type { approval } from "./approval.ts";
import { Id } from "./contract.ts";
import { ApprovalAction, CountersignRefusal } from "./countersign.ts";

const Input = Schema.Struct({
  action: ApprovalAction,
  messageId: Id,
  sensitivity: SensitivitySchema,
});

const detail = (reference: string, state: "pending" | "refused") => ({
  reference,
  state,
});

const Notice = Schema.Struct({
  did: Schema.String,
  id: Schema.String,
  replyTo: Schema.String,
});

export const registerApprovalTool = (
  pi: ExtensionAPI,
  current: () => ReturnType<typeof approval> | undefined
): void => {
  pi.registerTool({
    description:
      "Ask the paired iPhone to countersign one exact T3 action; this does not authorize the action yet.",
    // oxlint-disable-next-line typescript/promise-function-async -- The Effect runner owns the Promise.
    execute: (_toolCallId, input, signal) =>
      Effect.runPromise(
        Effect.gen(function* request() {
          const active = current();

          if (active === undefined) {
            return yield* new CountersignRefusal({ reason: "authority" });
          }

          const { action, messageId, sensitivity } = yield* Schema.decodeEffect(
            Input
          )(input).pipe(
            Effect.mapError(
              () => new CountersignRefusal({ reason: "malformed" })
            )
          );

          return yield* active.start(messageId, action, sensitivity);
        }).pipe(
          Effect.match({
            onFailure: (failure) => ({
              content: [
                {
                  text: `Countersign refused (${failure.reason}).`,
                  type: "text" as const,
                },
              ],
              details: detail(failure.reason, "refused"),
              isError: true,
            }),
            onSuccess: (askId) => ({
              content: [
                {
                  text: "Countersign requested. This is not approval.",
                  type: "text" as const,
                },
              ],
              details: detail(askId, "pending"),
            }),
          })
        ),
        signal === undefined ? undefined : { signal }
      ),
    label: "Request T3 countersign",
    name: "t3_door_countersign",
    parameters: Type.Object({
      action: Type.String({
        description:
          "Exact short action, including necessary names and amounts. Do not paste customer records.",
      }),
      messageId: Type.String({ description: "ID of the acknowledged T3 turn" }),
      sensitivity: Type.Union(
        [Type.Literal("customer-data"), Type.Literal("no-customer-data")],
        {
          description:
            "Use customer-data if the action names a customer or carries their data.",
        }
      ),
    }),
  });

  pi.events.on("ratking/message", (event) => {
    const active = current();
    const notice = Schema.decodeUnknownOption(Notice)(event);

    if (active !== undefined && Option.isSome(notice)) {
      const { did, id, replyTo } = notice.value;

      Effect.runFork(
        active
          .reply(replyTo, id, did)
          .pipe(Effect.andThen(active.reconcile()), Effect.ignore)
      );
    }
  });
};
