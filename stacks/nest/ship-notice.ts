import { Duration, Effect } from "effect";

import type { ShipAttempt, ShipReceipt } from "./ship-config.ts";

const recoveryNote = (recovered: boolean | undefined) => {
  if (recovered === undefined) {
    return "";
  }

  return recovered
    ? "; celld and seaweedfs were down after the failure and were started again"
    : "; RECOVERY FAILED: celld or seaweedfs is still down after the failed deploy, start them by hand";
};

export const shipResultNotice = (receipt: typeof ShipReceipt.Type) =>
  `ship ${receipt.sha.slice(0, 12)} ${receipt.result}; celld restart=${receipt.celldRestarted ?? "unknown"}; restart ${receipt.restartSeconds === null ? "unknown" : receipt.restartSeconds.toFixed(3)}s${receipt.restartReason === undefined ? "" : ` (${receipt.restartReason})`}${recoveryNote(receipt.recovered)} SR 🐀`;

export const announceRestart = Effect.fn("Ship.announceRestart")(
  function* announceRestart<E, R>(
    attempt: typeof ShipAttempt.Type,
    send: (text: string) => Effect.Effect<void, E, R>
  ) {
    const seconds = attempt.restart.noticeSeconds ?? 60;
    yield* send(
      `celld restart in ~${seconds} s for ${attempt.sha.slice(0, 12)} SR 🐀`
    );
    yield* Effect.sleep(Duration.seconds(seconds));
  }
);
