import type { Transaction } from "./store.ts";

export const redeliver = (tx: Transaction, now: number) => {
  for (const message of tx.delivered()) {
    const { expiresAt } = message.envelope.aad;

    if (expiresAt !== undefined && Date.parse(expiresAt) <= now) {
      continue;
    }

    const { previousSeq, seq } = tx.nextPosition(now);

    tx.append({
      $type: "sh.mschf.ratking.defs#messageEvent",
      ...(message.admission.via !== undefined &&
      message.admission.recordedAt !== undefined
        ? { admittedAt: message.admission.recordedAt }
        : undefined),
      envelope: message.envelope,
      previousSeq,
      receipt: message.current,
      seq,
    });
  }
};
