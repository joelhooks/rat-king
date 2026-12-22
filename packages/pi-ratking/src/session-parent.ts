import { Effect, FileSystem, Option, Predicate, Schema } from "effect";

import type { NameEntryValue } from "./name.ts";

const Header = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  type: Schema.Literal("session"),
});

const UNKNOWN_PARENT = "unknown-parent";

const headerId = (file: string) =>
  Effect.gen(function* readHeader() {
    const fs = yield* FileSystem.FileSystem;
    const handle = yield* fs.open(file, { flag: "r" });
    const bytes = yield* handle.readAlloc(16_384);

    const text = Option.match(bytes, {
      onNone: () => "",
      onSome: (value) => new TextDecoder().decode(value),
    });

    const header = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Header)
    )(text.split("\n")[0] ?? "");

    return header.id;
  }).pipe(Effect.scoped);

const fault = (error: Effect.Error<ReturnType<typeof headerId>>) => {
  if (Schema.isSchemaError(error)) {
    return "damaged";
  }

  return Predicate.isTagged(error.reason, "NotFound")
    ? "missing"
    : "unreadable";
};

const recordedParent = (session: string, entries: readonly NameEntryValue[]) =>
  entries.findLast((entry) => entry.session !== session)?.session;

const fallbackNotice = (reason: string, parent: string | undefined) =>
  `Rat King: the parent session file is ${reason}; ${
    parent === undefined
      ? "no earlier session is recorded here, so its parent is unknown"
      : `using parent ${parent} from this session's name history`
  }.`;

export const parentSessionId = (
  file: string | undefined,
  session: string,
  entries: readonly NameEntryValue[],
  warn: (message: string) => void
) =>
  file === undefined
    ? Effect.succeed(Option.none<string>())
    : headerId(file).pipe(
        Effect.tapError((failure) =>
          Effect.try(() => {
            warn(
              fallbackNotice(fault(failure), recordedParent(session, entries))
            );
          }).pipe(Effect.ignore)
        ),
        Effect.orElseSucceed(
          () => recordedParent(session, entries) ?? UNKNOWN_PARENT
        ),
        Effect.map(Option.some)
      );

export const forkLabel = (
  configured: Option.Option<string>,
  name: string | undefined,
  session: string
) => Option.getOrElse(configured, () => name ?? `fork-${session.slice(0, 6)}`);
