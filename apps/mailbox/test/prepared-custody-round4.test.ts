import { it } from "@effect/vitest";
import {
  ByteSize,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { verifyPreparedInputs } from "../../../stacks/nest/ship-inputs.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 1 }));

const owned = (process.getuid?.() ?? 0) + 1000;

const folders = (id: number) => ({
  helper: `/fixture-${id}/helper/tool`,
  list: `/fixture-${id}/list/candidates`,
});

const metadata = (
  type: FileSystem.File.Info["type"],
  mode: number,
  uid?: number
): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.none(),
  mode,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  type,
  uid: Option.fromNullishOr(uid),
});

const rootDir = metadata("Directory", 0o755, 0);

const rootFile = metadata("File", 0o644, 0);

const verify = (
  id: number,
  overrides: ReadonlyMap<string, FileSystem.File.Info> = new Map(),
  resolution: ReadonlyMap<string, string> = new Map()
) =>
  Effect.gen(function* check() {
    const { helper, list } = folders(id);
    const checks: string[] = [];

    const fs = FileSystem.makeNoop({
      lstat: (path) =>
        Effect.sync(() => {
          checks.push(path);

          return (
            overrides.get(path) ??
            (path === helper || path === list ? rootFile : rootDir)
          );
        }),
      realPath: (path) => Effect.succeed(resolution.get(path) ?? path),
    });

    const result = yield* verifyPreparedInputs([
      "--candidate-file",
      list,
      "--artifact-helper",
      helper,
    ]).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(Path.layer),
      Effect.result
    );

    return {
      checks,
      refusal: Result.isFailure(result) ? result.failure.reason : null,
    };
  });

it.effect.prop(
  "canonical paths and protected directories are walked through the filesystem root",
  [n],
  ([id]) =>
    Effect.gen(function* canonicalWalk() {
      const { helper, list } = folders(id);
      expect(yield* verify(id)).toEqual({
        checks: [
          helper,
          `/fixture-${id}/helper`,
          `/fixture-${id}`,
          "/",
          list,
          `/fixture-${id}/list`,
          `/fixture-${id}`,
          "/",
        ],
        refusal: null,
      });
    })
);

it.effect.prop(
  "a noncanonical helper path is refused before any file inspection",
  [n],
  ([id]) =>
    Effect.gen(function* canonicalHelper() {
      expect(
        yield* verify(
          id,
          new Map(),
          new Map([[folders(id).helper, `/different-${id}`]])
        )
      ).toEqual({ checks: [], refusal: "ArtifactHelperCustody" });
    })
);

it.effect.prop(
  "a group- or other-writable input file is refused according to its distinct custody role",
  [n, Schema.Literals(["helper", "list"]), Schema.Literals([0o020, 0o002])],
  ([id, role, writable]) =>
    Effect.gen(function* fileCustody() {
      const result = yield* verify(
        id,
        new Map([[folders(id)[role], metadata("File", 0o644 + writable, 0)]])
      );

      expect(result.refusal).toBe(
        role === "helper" ? "ArtifactHelperCustody" : "CandidateListCustody"
      );
    })
);

it.effect.prop(
  "a writable ancestor defeats custody even when the file and immediate parent are protected",
  [n, Schema.Literals([0o020, 0o002])],
  ([id, writable]) =>
    Effect.gen(function* ancestorCustody() {
      const result = yield* verify(
        id,
        new Map([
          [`/fixture-${id}`, metadata("Directory", 0o755 + writable, 0)],
        ])
      );

      expect(result.refusal).toBe("ArtifactHelperCustody");
    })
);

it.effect.prop(
  "a protected helper directory still needs the correct custodian",
  [n],
  ([id]) =>
    Effect.gen(function* trustedAncestor() {
      const result = yield* verify(
        id,
        new Map([
          [`/fixture-${id}/helper`, metadata("Directory", 0o755, owned)],
        ])
      );

      expect(result.refusal).toBe("ArtifactHelperCustody");
    })
);

it.effect.prop(
  "a candidate file may belong to a distinct builder only if its immediate directory belongs to the same builder",
  [n],
  ([id]) =>
    Effect.gen(function* chosenListOwner() {
      const { list } = folders(id);
      const files = new Map([[list, metadata("File", 0o644, owned)]]);
      expect((yield* verify(id, files)).refusal).toBe("CandidateListCustody");
      files.set(`/fixture-${id}/list`, metadata("Directory", 0o755, owned));
      expect((yield* verify(id, files)).refusal).toBeNull();
    })
);

it.effect.prop(
  "a missing numeric owner never authorizes an otherwise protected candidate file",
  [n],
  ([id]) =>
    Effect.gen(function* missingOwner() {
      const result = yield* verify(
        id,
        new Map([[folders(id).list, metadata("File", 0o644)]])
      );

      expect(result.refusal).toBe("CandidateListCustody");
    })
);
