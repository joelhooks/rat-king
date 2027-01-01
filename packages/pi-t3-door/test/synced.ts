// @effect-diagnostics nodeBuiltinImport:off -- Only the real node:fs and node:sqlite calls show when the door writes to disk.
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";
import { vi } from "vitest";

interface TranscriptSync {
  readonly promised: readonly string[];
  readonly text: string;
}

export const transcriptSyncs = Effect.fn("Test.transcriptSyncs")(
  function* transcriptSyncs(file: string, promised: () => readonly string[]) {
    const syncs: TranscriptSync[] = [];
    const sync = nodeFs.fsyncSync;

    const spy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation((fd) => {
      if (nodeFs.fstatSync(fd).ino === nodeFs.statSync(file).ino) {
        syncs.push({
          promised: promised(),
          text: nodeFs.readFileSync(file, "utf-8"),
        });
      }

      sync(fd);
    });

    syncBuiltinESMExports();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        spy.mockRestore();
        syncBuiltinESMExports();
      })
    );

    return {
      promisedTooEarly: (mark: (id: string) => string) =>
        promised().filter((id) => {
          const first = syncs.find(({ text }) => text.includes(mark(id)));

          return first === undefined || first.promised.includes(id);
        }),
    };
  }
);

export const ledgerRows = Effect.fn("Test.ledgerRows")(function* ledgerRows(
  stateDir: string,
  query: string
) {
  const db = yield* Effect.acquireRelease(
    Effect.sync(
      () => new DatabaseSync(`${stateDir}/ledger.sqlite`, { readOnly: true })
    ),
    (open) =>
      Effect.sync(() => {
        open.close();
      })
  );

  return () =>
    db
      .prepare(query)
      .all()
      .map(({ id }) => String(id));
});

export const syncLevels = Effect.gen(function* syncLevels() {
  const opened = yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(DatabaseSync.prototype, "exec")),
    (spy) =>
      Effect.sync(() => {
        spy.mockRestore();
      })
  );

  return () =>
    [...new Set<unknown>(opened.mock.contexts)].flatMap((db) =>
      db instanceof DatabaseSync && db.isOpen
        ? [db.prepare("PRAGMA synchronous").get()?.synchronous]
        : []
    );
});
