import { DatabaseSync } from "node:sqlite";

import { partKey, pendingKey } from "@rat-king/mailbox/replica";
import type { Cell } from "@rat-king/mailbox/replica";
import { Clock, Effect, FileSystem, Path, Schedule, Schema } from "effect";

import { exportCell } from "./export.ts";
import { fault } from "./holds.ts";

const folders = {
  AGENT: "Agent",
  AUTH_TOKENS: "AuthTokens",
  DESK: "Desk",
  ISSUER: "Issuer",
  MAILBOX: "Mailbox",
};

export const using = <A>(file: string, read: (db: DatabaseSync) => A) => {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });

  try {
    return read(db);
  } finally {
    db.close();
  }
};

const holds = (cell: typeof Cell.Type) => (db: DatabaseSync) => {
  const table = cell.binding === "ISSUER" ? "names" : "metadata";

  const present = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(table);

  return (
    present !== undefined &&
    (cell.binding === "ISSUER" ||
      db.prepare("SELECT value FROM metadata WHERE key='recipient'").get()
        ?.value === cell.name)
  );
};

export const locate = Effect.fn("LocalCell.locate")(function* locate(
  storage: string,
  cell: typeof Cell.Type
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(storage, folders[cell.binding]);

  const source = (yield* fs.readDirectory(folder)).find(
    (file) =>
      file.endsWith(".sqlite") && using(path.join(folder, file), holds(cell))
  );

  if (source === undefined) {
    return yield* fault("Missing primary cell");
  }

  return path.join(folder, source);
});

const Repairs = Schema.Struct({ remaining: Schema.Int, repaired: Schema.Int });

const repairs = Effect.fn("LocalCell.repairs")(function* repairs(
  storage: string
) {
  const file = yield* locate(storage, { binding: "ISSUER", name: "issuer" });

  const row = yield* Effect.try({
    catch: () => fault("Repairs are not planned yet"),
    try: () =>
      using(file, (db) =>
        db
          .prepare(
            "SELECT repaired,(SELECT count(*) FROM standing_repair) AS remaining FROM standing_repair_seed"
          )
          .get()
      ),
  });

  return yield* Schema.decodeUnknownEffect(Repairs)(row);
});

export const settled = (storage: string) =>
  repairs(storage).pipe(
    Effect.filterOrFail(
      ({ remaining }) => remaining === 0,
      () => fault("Standing repair is unfinished")
    ),
    Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 120 })
  );

export const localCut = Effect.fn("LocalCell.localCut")(function* localCut(
  storage: string,
  cell: typeof Cell.Type,
  watermark: string,
  previous: string | null = null
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* locate(storage, cell);
  const image = path.join(yield* fs.makeTempDirectoryScoped(), "image.sqlite");
  using(source, (db) => {
    db.prepare("VACUUM INTO ?").run(image);
  });

  const { body, head, parts } = exportCell(
    cell,
    watermark,
    image,
    previous === null ? undefined : { file: image, watermark: previous }
  );

  const sampled = yield* Clock.currentTimeMillis;

  return {
    body,
    objects: {
      ...Object.fromEntries(
        parts.map((part) => [
          partKey({ ...cell, watermark }, part.digest),
          part.body,
        ])
      ),
      [pendingKey({ ...cell, previous, watermark })]: JSON.stringify({
        body,
        digest: head.digest,
        sampled,
      }),
    },
  };
});

export const post = Effect.fn("LocalCell.post")(function* post(
  endpoint: string,
  name: string,
  objects: Readonly<Record<string, string>>,
  probe: string
) {
  const result = yield* Effect.promise(
    fetch.bind(globalThis, endpoint, {
      body: JSON.stringify({ name, objects, probe }),
      headers: { connection: "close" },
      method: "POST",
    })
  );

  return result.status;
});
