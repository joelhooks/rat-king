/* oxlint-disable eslint/max-classes-per-file -- Effect service and Schema contracts share their owning port. */
import type { PeerDocument } from "@rat-king/mailbox-client";
import { Document, Documents } from "@rat-king/mailbox-client/auth";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Settings } from "./config.ts";
import { suggestNames } from "./directory-view.ts";
import { ForkParent } from "./fork.ts";
import { withLock } from "./lock.ts";
import { AgentName, canonicalName, Did } from "./name.ts";

export const Entry = Schema.Struct({
  did: Did,
  document: Document,
  parent: Schema.optionalKey(ForkParent),
});

export const Entries = Schema.Record(AgentName, Entry);

export type EntriesValue = typeof Entries.Type;

export const LocalRetirement = Schema.Struct({
  retiredAt: Schema.optionalKey(Schema.Finite),
  source: Schema.Literals(["import", "retire"]),
  successor: Schema.optionalKey(AgentName),
});

export const RetiredNames = Schema.Record(AgentName, LocalRetirement);

export type RetiredNamesValue = typeof RetiredNames.Type;

export interface Resolved {
  readonly name: string;
  readonly did: string;
  readonly document: PeerDocument;
  readonly parent?: typeof ForkParent.Type;
  readonly roleTarget?: boolean;
  readonly status?: "live" | "idle" | "retired" | "unknown";
}

export interface Listed {
  readonly name: string;
  readonly did: string;
  readonly reserved: boolean;
  readonly aliases: readonly string[];
  readonly parent?: typeof ForkParent.Type;
  readonly roleTarget?: boolean;
  readonly status?: Resolved["status"];
}

export class UnknownName extends Schema.TaggedError<UnknownName>()(
  "UnknownName",
  {
    name: Schema.String,
    reason: Schema.String,
    suggestions: Schema.optionalKey(Schema.Array(Schema.String)),
  }
) {}

export class DirectoryError extends Schema.TaggedError<DirectoryError>()(
  "DirectoryError",
  { reason: Schema.String }
) {}

export class Directory extends Context.Service<
  Directory,
  {
    readonly retired: Effect.Effect<RetiredNamesValue>;
    readonly importRetired: (
      names: readonly string[]
    ) => Effect.Effect<
      { readonly added: number; readonly already: number },
      DirectoryError
    >;
    readonly recordRetired: (
      name: string,
      successor?: string
    ) => Effect.Effect<void, DirectoryError>;
    readonly clearRetired: (
      name: string
    ) => Effect.Effect<void, DirectoryError>;
    readonly resolve: (name: string) => Effect.Effect<Resolved, UnknownName>;
    readonly nameOf: (did: string) => Effect.Effect<Option.Option<string>>;
    readonly list: Effect.Effect<readonly Listed[]>;
    readonly documents: Effect.Effect<readonly PeerDocument[]>;
    readonly recordMany?: (
      rows: readonly Resolved[]
    ) => Effect.Effect<void, DirectoryError>;
    readonly record: (
      name: string,
      document: PeerDocument,
      parent?: typeof ForkParent.Type
    ) => Effect.Effect<void, DirectoryError>;
  }
>()("pi-ratking/Directory") {}

export const writePrivateJson = Effect.fn("RatKing.writePrivateJson")(
  function* writePrivateJson(file: string, json: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;

    const temp = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${now}.tmp`
    );

    yield* fs.makeDirectory(path.dirname(file), {
      mode: 0o700,
      recursive: true,
    });
    yield* fs.writeFileString(temp, json, { flag: "wx", mode: 0o600 });
    yield* fs.rename(temp, file);
  }
);

const emptyEntries: EntriesValue = Object.freeze({});

interface CachedFile {
  readonly entries: EntriesValue;
  readonly raw: string;
}

const DirectoryCache = Context.Reference<Map<string, CachedFile>>(
  "pi-ratking/DirectoryCache",
  { defaultValue: () => new Map() }
);

const decodeEntries = Schema.decodeResult(Schema.fromJsonString(Entries), {
  onExcessProperty: "error",
});

const deepFreeze = <A>(value: A): A => {
  if (Predicate.isObjectOrArray(value)) {
    for (const part of Object.values(value)) {
      deepFreeze(part);
    }

    Object.freeze(value);
  }

  return value;
};

const sameEntry = Schema.toEquivalence(Entry);

const keepKnown = (known: EntriesValue, decoded: EntriesValue): EntriesValue =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(decoded).map(([name, entry]) => {
        const before = Object.hasOwn(known, name) ? known[name] : undefined;

        return [
          name,
          before !== undefined && sameEntry(before, entry)
            ? before
            : deepFreeze(entry),
        ];
      })
    )
  );

export const readDirectoryEntries = Effect.fn("Directory.readEntries")(
  function* readEntries(file: string) {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* DirectoryCache;

    return yield* fs.readFileString(file).pipe(
      Effect.flatMap((raw) => {
        const cached = files.get(file);

        if (cached?.raw === raw) {
          return Effect.succeed(cached.entries);
        }

        return Effect.fromResult(
          Result.map(decodeEntries(raw), (decoded) => {
            const entries = keepKnown(cached?.entries ?? emptyEntries, decoded);

            files.set(file, { entries, raw });

            return entries;
          })
        );
      }),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(emptyEntries)
      )
    );
  },
  Effect.mapError(
    () =>
      new DirectoryError({
        reason: "Local identity directory is unreadable; nothing was written",
      })
  )
);

export const configuredDocuments = Effect.fn("Directory.configuredDocuments")(
  function* configuredDocuments(files: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;

    const groups = yield* Effect.all(
      files.map((file) =>
        fs.readFileString(file).pipe(
          Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Documents))),
          Effect.orElseSucceed((): readonly PeerDocument[] => [])
        )
      )
    );

    return groups.flat();
  }
);

export const directoryLayer = Layer.effect(
  Directory,
  Effect.gen(function* makeDirectory() {
    const settings = yield* Settings;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const overlayFile = path.join(settings.state, "retired.json");

    const readRetired = Effect.gen(function* readRetired() {
      if (!(yield* fs.exists(overlayFile))) {
        return {};
      }

      return yield* Schema.decodeEffect(Schema.fromJsonString(RetiredNames))(
        yield* fs.readFileString(overlayFile)
      );
    }).pipe(
      Effect.mapError(
        () =>
          new DirectoryError({
            reason:
              "Local retired overlay is unreadable; identity directory was not changed",
          })
      )
    );

    const modifyRetired = <A>(
      change: (known: RetiredNamesValue) => {
        readonly changed: boolean;
        readonly next: RetiredNamesValue;
        readonly result: A;
      }
    ) =>
      withLock(
        path.join(settings.state, "locks"),
        "directory",
        Effect.gen(function* updateRetiredOverlay() {
          const update = change(yield* readRetired);

          if (update.changed) {
            yield* writePrivateJson(
              overlayFile,
              yield* Schema.encodeEffect(Schema.fromJsonString(RetiredNames))(
                update.next
              )
            );
          }

          return update.result;
        })
      ).pipe(
        Effect.mapError(
          () =>
            new DirectoryError({
              reason:
                "Local retired overlay update failed; identity directory was not changed",
            })
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path)
      );

    const readEntries = readDirectoryEntries(settings.directory).pipe(
      Effect.provideService(FileSystem.FileSystem, fs)
    );

    const entries = readEntries.pipe(
      Effect.tapError((failure) => Effect.logWarning(failure.reason)),
      Effect.orElseSucceed(() => emptyEntries)
    );

    const configured = configuredDocuments(settings.documents).pipe(
      Effect.provideService(FileSystem.FileSystem, fs)
    );

    const reservedDid = (name: string) =>
      Option.fromNullishOr(settings.reserved[name]?.did);

    const resolve = Effect.fn("Directory.resolve")(function* resolve(
      requested: string
    ) {
      const name = canonicalName(settings.reserved, requested);
      const known = yield* entries;

      const did = Option.orElse(reservedDid(name), () =>
        Option.fromNullishOr(known[name]?.did)
      );

      if (Option.isNone(did)) {
        const suggestions = suggestNames(requested, [
          ...Object.keys(settings.reserved),
          ...Object.keys(known),
        ]);

        return yield* new UnknownName({
          name: requested,
          reason: `No Rat King identity has this name${suggestions.length === 0 ? "" : `; did you mean ${suggestions.join(", ")}?`}`,
          suggestions,
        });
      }

      const document =
        known[name]?.did === did.value
          ? known[name]?.document
          : (yield* configured).find((candidate) => candidate.id === did.value);

      if (document === undefined) {
        return yield* new UnknownName({
          name: requested,
          reason: "No public document is known for this name",
        });
      }

      const resolved: Resolved = { did: did.value, document, name };
      const parent = known[name]?.parent;

      if (parent !== undefined) {
        Object.assign(resolved, { parent });
      }

      return resolved;
    });

    const recordMany = Effect.fn("Directory.recordMany")(
      function* recordMany(
        rows: readonly Pick<Resolved, "name" | "document" | "parent">[]
      ) {
        yield* withLock(
          path.join(settings.state, "locks"),
          "directory",
          Effect.gen(function* write() {
            const known = { ...(yield* readEntries) };

            for (const { name, document, parent } of rows) {
              const entry: typeof Entry.Type = { did: document.id, document };
              const lineage = parent ?? known[name]?.parent;

              if (lineage !== undefined) {
                Object.assign(entry, { parent: lineage });
              }

              Object.defineProperty(known, name, {
                configurable: true,
                enumerable: true,
                value: entry,
              });
            }

            const next = yield* Schema.encodeEffect(
              Schema.fromJsonString(Entries)
            )(known);

            yield* writePrivateJson(settings.directory, next);
          })
        );
      },
      Effect.mapError((failure) =>
        Schema.is(DirectoryError)(failure)
          ? failure
          : new DirectoryError({ reason: "Directory write failed" })
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    );

    return Directory.of({
      clearRetired: Effect.fn("Directory.clearRetired")(
        function* clearRetired(name) {
          yield* modifyRetired((known) => {
            const next = Record.remove(known, name);

            return {
              changed: Object.hasOwn(known, name),
              next,
              result: undefined,
            };
          });
        }
      ),
      documents: Effect.gen(function* documents() {
        const known = yield* entries;
        const docs = yield* configured;

        return [
          ...docs,
          ...Object.values(known).map((entry) => entry.document),
        ];
      }),
      importRetired: Effect.fn("Directory.importRetired")(
        function* importRetired(names) {
          const validated = yield* Schema.decodeUnknownEffect(
            Schema.Array(AgentName)
          )(names).pipe(
            Effect.mapError(
              () =>
                new DirectoryError({
                  reason: "Invalid name in retired import; nothing was written",
                })
            )
          );

          return yield* modifyRetired((known) => {
            const next = { ...known };
            let added = 0;
            let already = 0;

            for (const name of validated) {
              if (Object.hasOwn(next, name)) {
                already += 1;
              } else {
                next[name] = { source: "import" };
                added += 1;
              }
            }

            return { changed: added > 0, next, result: { added, already } };
          });
        }
      ),
      list: Effect.gen(function* list() {
        const known = yield* entries;

        const reserved = Object.entries(settings.reserved).map(
          ([name, entry]) => ({
            aliases: entry.aliases ?? [],
            did: entry.did,
            name,
            reserved: true,
          })
        );

        const minted = Object.entries(known)
          .filter(([name]) => !Object.hasOwn(settings.reserved, name))
          .map(([name, entry]) => {
            const listed: Listed = {
              aliases: [],
              did: entry.did,
              name,
              reserved: false,
            };

            if (entry.parent !== undefined) {
              Object.assign(listed, { parent: entry.parent });
            }

            return listed;
          });

        return [...reserved, ...minted].toSorted((a, b) =>
          a.name.localeCompare(b.name)
        );
      }),
      nameOf: Effect.fn("Directory.nameOf")(function* nameOf(did) {
        const known = yield* entries;

        const reserved = Object.entries(settings.reserved).find(
          ([, entry]) => entry.did === did
        );

        const minted = Object.entries(known).find(
          ([, entry]) => entry.did === did
        );

        return Option.fromNullishOr((reserved ?? minted)?.[0]);
      }),
      record: (name, document, parent) =>
        recordMany([
          parent === undefined
            ? { document, name }
            : { document, name, parent },
        ]),
      recordMany,
      recordRetired: Effect.fn("Directory.recordRetired")(
        function* recordRetired(name, destination) {
          const raw = {
            retiredAt: yield* Clock.currentTimeMillis,
            source: "retire",
          };

          if (destination !== undefined) {
            Object.assign(raw, { successor: destination });
          }

          const record = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ name: AgentName, retirement: LocalRetirement })
          )({ name, retirement: raw }).pipe(
            Effect.mapError(
              () => new DirectoryError({ reason: "Invalid local retirement" })
            )
          );

          yield* modifyRetired((known) => ({
            changed: true,
            next: { ...known, [record.name]: record.retirement },
            result: undefined,
          }));
        }
      ),
      resolve,
      retired: readRetired.pipe(
        Effect.tapError((failure) => Effect.logWarning(failure.reason)),
        Effect.orElseSucceed((): RetiredNamesValue => ({}))
      ),
    });
  })
);
