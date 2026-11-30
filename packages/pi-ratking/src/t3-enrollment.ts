import { deriveRecord } from "@rat-king/ratking-client/t3-enrollment";
import { Effect, Option } from "effect";

export const T3_NOT_ENROLLED =
  "thread not enrolled and no name could be derived from its project; run Pi from the thread's git checkout or ask the owning desk to enrol it";

export const threadName = (thread: string, cwd: string) =>
  deriveRecord(thread, cwd).pipe(
    Effect.map((derived) => Option.some(derived.record.name)),
    Effect.orElseSucceed(() => Option.none<string>())
  );

export { enrolledName } from "@rat-king/ratking-client/t3-enrollment";
