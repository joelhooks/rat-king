import { isContextOverflow } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const needsCompaction = (entry: SessionEntry): boolean =>
  entry.type === "message" &&
  entry.message.role === "assistant" &&
  (entry.message.stopReason === "length" || isContextOverflow(entry.message));

export const recovering = (entries: readonly SessionEntry[]): boolean => {
  const index = entries.findLastIndex(
    (entry) => entry.type === "message" && entry.message.role === "assistant"
  );

  const failed = entries[index];

  if (failed === undefined) {
    return false;
  }

  const after = entries.slice(index + 1);

  return (
    after.some(
      (entry) =>
        entry.type === "context_edit" &&
        entry.targetId === failed.id &&
        entry.replacement === null
    ) &&
    (!needsCompaction(failed) ||
      after.some((entry) => entry.type === "compaction"))
  );
};
