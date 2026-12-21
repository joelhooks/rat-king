import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { expect } from "vitest";

import { lockReader, readerLeaseJournal } from "../src/reader-lease.ts";

const did = "did:web:reader.example.invalid";

it.effect.prop(
  "a restart replays only the pending attempt, then resumes the last saved fence; a torn journal never falls back to legacy ownership",
  [Schema.NonEmptyString, Schema.Boolean],
  ([session, legacy]) =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const old = { generation: 1, leaseId: "old" };
      const next = { generation: 2, leaseId: "next" };
      const fallback = legacy ? Option.some(old) : Option.none<typeof old>();
      const open = readerLeaseJournal(root, did, session);
      const first = yield* (yield* open).pending(fallback);
      expect(first.resume).toEqual(legacy ? old : undefined);
      expect(first.attempt).toMatch(/^[0-9a-f]{32}$/u);
      expect(yield* (yield* open).pending(Option.some(next))).toEqual(first);
      yield* (yield* open).save(next);
      const resumed = yield* (yield* open).pending(fallback);
      expect(resumed.resume).toEqual(next);
      expect(resumed.attempt).not.toBe(first.attempt);
      const [file] = yield* fs.readDirectory(root);
      yield* fs.writeFileString(
        path.join(root, file ?? ""),
        '{"_tag":"Saved",'
      );
      expect(yield* Effect.flip((yield* open).pending(fallback))).toMatchObject(
        { error: "MailboxUnavailable" }
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "failed checkpoint writes cannot acknowledge a grant or invent a fresh attempt, even with a saved fence",
  [Schema.NonEmptyString],
  ([session]) =>
    Effect.gen(function* unwritable() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const open = readerLeaseJournal(root, did, session);

      const journal = yield* open.pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            writeFileString: () => fs.writeFileString(root, "blocked"),
          })
        )
      );

      const tuple = { generation: 3, leaseId: "saved" };
      const unavailable = { error: "MailboxUnavailable" };
      expect(yield* Effect.flip(journal.pending(Option.none()))).toMatchObject(
        unavailable
      );
      expect(yield* Effect.flip(journal.save(tuple))).toMatchObject(
        unavailable
      );
      expect(yield* fs.readDirectory(root)).toEqual([]);
      yield* (yield* open).save(tuple);
      expect(yield* Effect.flip(journal.pending(Option.none()))).toMatchObject(
        unavailable
      );
      expect((yield* (yield* open).pending(Option.none())).resume).toEqual(
        tuple
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "a live reader excludes the same identity, not its neighbour, and shutdown releases the lock",
  [Schema.NonEmptyString, Schema.Boolean],
  ([session, otherDid]) =>
    Effect.gen(function* ownership() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const claim = lockReader(root, did, session);
      yield* Effect.gen(function* whileLive() {
        yield* claim;
        expect(yield* Effect.flip(claim)).toMatchObject({
          error: "LocalReaderBusy",
        });
        yield* lockReader(
          root,
          otherDid ? "did:web:other.example.invalid" : did,
          otherDid ? session : `${session}-other`
        );
      }).pipe(Effect.scoped);
      yield* claim;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);
