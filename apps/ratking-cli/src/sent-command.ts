import { Settings } from "@rat-king/ratking-client/config";
import { canonicalName } from "@rat-king/ratking-client/name";
import { NotDelivered } from "@rat-king/ratking-client/ratking";
import { readReceipts } from "@rat-king/ratking-client/receipt-ledger";
import { DateTime, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { commonFlags, conclude, resolveSigner } from "./session.ts";

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const sentCommand = Command.make(
  "sent",
  {
    ...commonFlags,
    since: Flag.Date("since").pipe(Flag.optional),
    to: Flag.String("to").pipe(Flag.optional),
  },
  (args) =>
    conclude(
      "sent",
      args,
      Effect.gen(function* sent() {
        const settings = yield* Settings;
        const signer = yield* resolveSigner(args.as, "inspect");
        const from = canonicalName(settings.reserved, signer.name);

        const receipts = yield* readReceipts(settings.state, {
          from,
          since: Option.getOrUndefined(args.since)?.getTime(),
          to: Option.getOrUndefined(args.to),
        }).pipe(
          Effect.mapError(
            () =>
              new NotDelivered({
                code: "NotAttempted",
                reason:
                  "Could not read the local receipt ledger; history is unknown",
              })
          )
        );

        return {
          document: { from, receipts },
          lines: [
            `${from}: ${receipts.length} local acceptance receipts`,
            ...receipts.map(
              (row) =>
                `${iso(row.acceptedAt)} ${row.id} → ${row.to} seq=${row.seq} generation=${row.recipientGeneration} ack=${row.ackedAt === "unknown" ? "unknown" : iso(row.ackedAt)} session=${row.senderSession}`
            ),
          ],
        };
      })
    )
).pipe(
  Command.withDescription(
    "Read local acceptance receipts by sender. Filter by inclusive ISO date and resolved recipient name."
  )
);
