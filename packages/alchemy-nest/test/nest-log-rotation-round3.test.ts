import { gunzipSync } from "node:zlib";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { rotateLog } from "../../../stacks/nest/log-rotation.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const small = integer(1, 200);

const instant = 1_800_000_000_000;

const retention = 30 * 86_400_000;

const archiveName = (at: number, stem = "trace") =>
  `${stem}.${DateTime.formatIso(DateTime.makeUnsafe(at)).replaceAll(/[-:.]/gu, "")}.log.gz`;

const payload = Schema.Uint8Array.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(200)
);

it.effect.prop(
  "rotation checkpoints a private gzip that reconstructs exactly the prior bytes before clearing the source",
  [payload, small],
  ([bytes, offset]) =>
    Effect.gen(function* rotatedArchive() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const file = `${directory}/trace.log`;
      yield* fs.writeFile(file, bytes);
      const result = yield* rotateLog(file, instant + offset, bytes.length - 1);
      const archive = `${directory}/${archiveName(instant + offset)}`;
      expect(result).toEqual({ archive, pruned: [] });
      expect(Uint8Array.from(gunzipSync(yield* fs.readFile(archive)))).toEqual(
        bytes
      );
      expect((yield* fs.stat(archive)).mode % 0o1000).toBe(0o600);
      expect(yield* fs.readFile(file)).toHaveLength(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a file exactly at the size limit is never truncated",
  [payload],
  ([bytes]) =>
    Effect.gen(function* exactLimit() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const file = `${directory}/trace.log`;
      yield* fs.writeFile(file, bytes);
      const result = yield* rotateLog(file, instant, bytes.length);
      expect(result.archive).toBeUndefined();
      expect(Uint8Array.from(yield* fs.readFile(file))).toEqual(bytes);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a collision with an existing archive leaves both archive and source unmodified",
  [payload, small],
  ([bytes, offset]) =>
    Effect.gen(function* preserveSource() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const file = `${directory}/trace.log`;
      const archive = `${directory}/${archiveName(instant + offset)}`;
      yield* fs.writeFile(file, bytes);
      yield* fs.writeFileString(archive, "previous archive");
      yield* rotateLog(file, instant + offset, 1).pipe(Effect.flip);
      expect(yield* fs.readFileString(archive)).toBe("previous archive");
      expect(Uint8Array.from(yield* fs.readFile(file))).toEqual(bytes);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "retention prunes only archives strictly beyond thirty days",
  [small],
  ([offset]) =>
    Effect.gen(function* archiveAgeBoundary() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const file = `${directory}/trace.log`;
      const now = instant + offset;
      const old = archiveName(now - retention - 1);
      const exact = archiveName(now - retention);
      yield* fs.writeFileString(file, "");
      yield* fs.writeFileString(`${directory}/${old}`, "expired");
      yield* fs.writeFileString(`${directory}/${exact}`, "retain");
      expect(yield* rotateLog(file, now)).toEqual({
        archive: undefined,
        pruned: [old],
      });
      expect(yield* fs.exists(`${directory}/${old}`)).toBe(false);
      expect(yield* fs.exists(`${directory}/${exact}`)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "retention never touches stale-looking files with a different stem or invalid timestamp",
  [small],
  ([offset]) =>
    Effect.gen(function* unrelatedArchives() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const file = `${directory}/trace.log`;
      const other = archiveName(instant - retention - offset, "trace-peer");
      const invalid = `trace.preflight-${offset}.log.gz`;
      yield* fs.writeFileString(file, "");
      yield* fs.writeFileString(`${directory}/${other}`, "unrelated");
      yield* fs.writeFileString(`${directory}/${invalid}`, "unrelated");
      expect((yield* rotateLog(file, instant)).pruned).toEqual([]);
      expect(yield* fs.exists(`${directory}/${other}`)).toBe(true);
      expect(yield* fs.exists(`${directory}/${invalid}`)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a missing source does not authorize deleting any adjacent archive",
  [small],
  ([offset]) =>
    Effect.gen(function* missingSource() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "rotation-",
      });

      const old = `${directory}/${archiveName(instant - retention - offset)}`;
      yield* fs.writeFileString(old, "old archive");
      expect(yield* rotateLog(`${directory}/trace.log`, instant)).toEqual({
        archive: undefined,
        pruned: [],
      });
      expect(yield* fs.readFileString(old)).toBe("old archive");
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);
