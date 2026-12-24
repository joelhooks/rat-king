import { Settings } from "@rat-king/ratking-client/config";
import { canonicalName } from "@rat-king/ratking-client/name";
import { delivery } from "@rat-king/ratking-client/outbox";
import type { Delivery } from "@rat-king/ratking-client/outbox";
import { Effect } from "effect";
import { Argument, Command } from "effect/cli";

import { Usage } from "./faults.ts";
import { commonFlags, conclude, resolveSigner } from "./session.ts";

const line = (result: typeof Delivery.Type) => {
  const status = `${result.id} ${result.state}`;

  if (result.state === "queued") {
    return `${status} deliverBy=${result.deliverBy}`;
  }

  if (result.state === "failed") {
    return `${status} ${result.code}: ${result.reason.replaceAll(/\s+/gu, " ")}`;
  }

  return status;
};

export const deliveryCommand = Command.make(
  "delivery",
  { ...commonFlags, id: Argument.String("id") },
  (args) =>
    conclude(
      "delivery",
      args,
      Effect.gen(function* lookupDelivery() {
        const settings = yield* Settings;
        const signer = yield* resolveSigner(args.as, "inspect");
        const from = canonicalName(settings.reserved, signer.name);

        const document = yield* delivery(settings.state, from, args.id).pipe(
          Effect.mapError(
            (error) =>
              new Usage({
                accepted:
                  "a local sender name, message ID and readable delivery records",
                fix: "Check local state and retry delivery; do not resend the message.",
                reason: error.reason,
              })
          )
        );

        return { document, lines: [line(document)] };
      })
    )
).pipe(
  Command.withDescription(
    "Read local delivery evidence by message ID without sending or flushing mail."
  )
);
