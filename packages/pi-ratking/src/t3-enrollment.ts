import {
  enrolledName,
  enrolThread,
} from "@rat-king/ratking-client/t3-enrollment";
import { Effect, Option } from "effect";

export const T3_NOT_ENROLLED =
  "thread not enrolled and could not be enrolled from its project; ask the owning desk to enrol it";

export const threadName = (thread: string, cwd: string) =>
  enrolledName(thread).pipe(
    Effect.filterOrElse(Option.isSome, () =>
      enrolThread(thread, cwd).pipe(
        Effect.map((record) => Option.some(record.name))
      )
    ),
    Effect.orElseSucceed(() => Option.none<string>())
  );

export { enrolledName } from "@rat-king/ratking-client/t3-enrollment";
