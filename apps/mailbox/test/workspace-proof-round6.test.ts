import { it } from "@effect/vitest";
import { ByteSize, Effect, FileSystem, Option, Path, Schema } from "effect";
import { expect } from "vitest";

import { verifyShipWorkspace } from "../../../stacks/nest/ship-prepared-evidence.ts";

const component = Schema.Int.check(
  Schema.isBetween({ maximum: 9999, minimum: 1 })
);

const uid = process.getuid?.() ?? 0;

const check = (
  workspace: string,
  stat: (target: string) => {
    mode?: number;
    type?: FileSystem.File.Info["type"];
    owner: number;
  },
  canonical = workspace
) =>
  verifyShipWorkspace(workspace).pipe(
    Effect.provide([
      Path.layer,
      FileSystem.layerNoop({
        lstat: (target) =>
          Effect.sync(() => {
            const { mode = 0o755, owner, type = "Directory" } = stat(target);

            return {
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
              uid: Option.some(owner),
            };
          }),
        realPath: () => Effect.succeed(canonical),
      }),
    ])
  );

const base = "/fixtures";

it.effect.prop(
  "the workspace may have root-owned system ancestors but must itself belong to the operator",
  [component],
  ([n]) =>
    Effect.gen(function* workspaceOwnership() {
      const workspace = `${base}/workspace-${n}`;
      expect(
        yield* check(workspace, (target) => ({
          owner: target === workspace ? uid : 0,
        })).pipe(Effect.isSuccess)
      ).toBe(true);

      if (uid !== 0) {
        expect(
          yield* check(workspace, () => ({ owner: 0 })).pipe(Effect.isFailure)
        ).toBe(true);
      }
    })
);

it.effect.prop(
  "a foreign-owned ancestor is not trusted even above an owned workspace",
  [component],
  ([n]) =>
    Effect.gen(function* ancestorOwner() {
      const workspace = `${base}/workspace-${n}`;
      expect(
        yield* check(workspace, (target) => ({
          owner: target === base ? uid + n : uid,
        })).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "group or other write permission anywhere in the ancestry disqualifies the proof",
  [component, Schema.Literals([0o775, 0o757]), Schema.Boolean],
  ([n, mode, leaf]) =>
    Effect.gen(function* workspaceMode() {
      const workspace = `${base}/workspace-${n}`;
      const untrusted = leaf ? workspace : base;
      expect(
        yield* check(workspace, (target) => ({
          mode: target === untrusted ? mode : 0o755,
          owner: uid,
        })).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "canonicalizing a different path cannot turn the supplied workspace into a proof",
  [component],
  ([n]) =>
    Effect.gen(function* canonicalPath() {
      const workspace = `${base}/workspace-${n}`;
      expect(
        yield* check(
          workspace,
          () => ({ owner: uid }),
          `${base}/alternate-${n}`
        ).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "relative workspace names are rejected before realpath or ancestry probes",
  [component],
  ([n]) =>
    Effect.gen(function* relativeWorkspace() {
      const path = `workspace-${n}`;

      const fs = FileSystem.layerNoop({
        lstat: () => Effect.die("No metadata read"),
        realPath: () => Effect.die("No path resolution"),
      });

      expect(
        yield* verifyShipWorkspace(path).pipe(
          Effect.provide([Path.layer, fs]),
          Effect.isFailure
        )
      ).toBe(true);
    })
);
