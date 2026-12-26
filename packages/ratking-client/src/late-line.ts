import { DateTime, Option } from "effect";

import { age } from "./presence.ts";
import { refParts, sentAt } from "./shared-id.ts";

export const LATE_MS = 1_800_000;

const spoken = (sent: number, now: number) => {
  const at = DateTime.formatIso(DateTime.makeUnsafe(sent));

  return `sent ${age(now - sent)} ago (${at.slice(0, 16).replace("T", " ")} UTC)`;
};

export const lateLine = (
  ids: readonly string[],
  now: number
): Option.Option<string> => {
  const late = ids.flatMap((ref) =>
    sentAt(refParts(ref).id).pipe(
      Option.filter((sent) => now - sent >= LATE_MS),
      Option.map((sent) => ({ ref, when: spoken(sent, now) })),
      Option.toArray
    )
  );

  const [first] = late;

  if (first === undefined) {
    return Option.none();
  }

  return Option.some(
    ids.length === 1
      ? `⏳ Late: ${first.when}, shown to you only now. Check whether it still applies.`
      : `⏳ Late, shown to you only now: ${late
          .map(({ ref, when }) => `id ${ref} ${when}`)
          .join("; ")}. Check what still applies.`
  );
};
