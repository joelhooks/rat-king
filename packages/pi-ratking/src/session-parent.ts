import { Effect, FileSystem, Option, Schema } from "effect";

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

const recordedParent = (session: string, entries: readonly NameEntryValue[]) =>
  entries.findLast((entry) => entry.session !== session)?.session ??
  UNKNOWN_PARENT;

export const parentSessionId = (
  file: string | undefined,
  session: string,
  entries: readonly NameEntryValue[]
) =>
  file === undefined
    ? Effect.succeed(Option.none<string>())
    : headerId(file).pipe(
        Effect.orElseSucceed(() => recordedParent(session, entries)),
        Effect.map(Option.some)
      );

export const forkLabel = (
  configured: Option.Option<string>,
  name: string | undefined,
  session: string
) => Option.getOrElse(configured, () => name ?? `fork-${session.slice(0, 6)}`);
