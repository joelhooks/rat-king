import { Settings } from "@rat-king/ratking-client/config";
import { canonicalName } from "@rat-king/ratking-client/name";
import { NotDelivered } from "@rat-king/ratking-client/ratking";
import { scanReceipts } from "@rat-king/ratking-client/receipt-ledger";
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

        const { receipts, skipped } = yield* scanReceipts(settings.state, {
          from,
          since: Option.getOrUndefined(args.since)?.getTime(),
          to: Option.isSome(args.to)
            ? canonicalName(settings.reserved, args.to.value.trim())
            : undefined,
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
          document: { from, receipts, skipped },
          lines: [
            `${from}: ${receipts.length} local acceptance receipts`,
            ...(skipped === 0
              ? []
              : [
                  `Skipped ${skipped} corrupt or incomplete ledger rows; history is partial.`,
                ]),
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
