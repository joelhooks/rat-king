import { Effect } from "effect";

import { failure } from "./failure.ts";

export const eventPositions = (watermark: () => number) => {
  let nextWarning = Number.NEGATIVE_INFINITY;

  return (now: number) => {
    const previousSeq = watermark();
    const seq = Math.max(previousSeq + 1, now);

    if (!Number.isSafeInteger(seq) || seq <= 0) {
      throw failure("MailboxUnavailable", 503, "Sequence exhausted");
    }

    const lagMs = previousSeq - now;

    if (lagMs > 60_000 && now >= nextWarning) {
      nextWarning = now + 600_000;
      Effect.runSync(Effect.logWarning(`MAILBOX_CLOCK_BEHIND lagMs=${lagMs}`));
    }

    return { previousSeq, seq };
  };
};
