import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import type { Node } from "typescript/unstable/ast";
import {
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  isTemplateLiteralLikeNode,
} from "typescript/unstable/ast/is";
import { visitEachChild } from "typescript/unstable/ast/visitor";
import { API } from "typescript/unstable/sync";
import { expect } from "vitest";

import { fauxCell, optional } from "../src/replica.ts";
import { trafficDid } from "../src/traffic-store.ts";

const writeTarget =
  /\b(?<verb>insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from|drop\s+table(?:\s+if\s+exists)?)\s+(?:\w+\s*\.\s*)?(?<target>traffic\b|$)/giu;

const writes = (text: string) => {
  const normalized = text
    .replaceAll(/\/\*[\s\S]*?\*\/|--[^\n]*/gu, " ")
    .replaceAll(/["'`[\]]/gu, "");

  return Array.from(normalized.matchAll(writeTarget), ([, verb, target]) =>
    target === "" ? `dynamic:${verb?.toLowerCase()}` : "sql"
  );
};

const journalReferences = (
  files: readonly string[],
  root: string,
  path: Path.Path
) => {
  const api = new API();
  const sites: string[] = [];

  try {
    using snapshot = api.updateSnapshot({ openFiles: [...files] });

    for (const file of files) {
      const source = snapshot
        .getDefaultProjectForFile(file)
        ?.program.getSourceFile(file);

      if (!source) {
        throw new Error(`Cannot check Traffic writers in ${file}`);
      }

      const visit = (node: Node) => {
        if (
          isIdentifier(node) ||
          isStringLiteral(node) ||
          isNoSubstitutionTemplateLiteral(node) ||
          isTemplateLiteralLikeNode(node)
        ) {
          const site = path.relative(root, file);

          if (["recordTraffic", "appendTraffic"].includes(node.text)) {
            sites.push(`${site}:${node.text}`);
          } else if (!isIdentifier(node)) {
            for (const write of writes(node.text)) {
              sites.push(`${site}:${write}`);
            }
          }
        }

        return visitEachChild(node, visit);
      };

      visit(source);
    }

    return sites.toSorted();
  } finally {
    api.close();
  }
};

it.effect(
  "only the ordered outbox writes live Traffic; replica restore writes practice mailboxes only",
  () =>
    Effect.gen(function* singleWriter() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(path.join(import.meta.dirname, "../src"));
      const files = yield* fs.glob("**/*.ts", { root });

      expect(fauxCell({ binding: "MAILBOX", name: trafficDid })).toBe(false);
      expect(optional.MAILBOX).not.toContain("traffic");
      expect(
        journalReferences(
          files.map((name) => path.join(root, name)),
          root,
          path
        )
      ).toEqual([
        "replica-mailbox.ts:dynamic:drop table if exists",
        "replica-restore.ts:dynamic:delete from",
        "replica-restore.ts:dynamic:delete from",
        "replica-restore.ts:dynamic:delete from",
        "replica-restore.ts:dynamic:insert into",
        "traffic-store.ts:appendTraffic",
        "traffic-store.ts:sql",
        "worker.ts:appendTraffic",
        "worker.ts:appendTraffic",
        "worker.ts:recordTraffic",
        "worker.ts:recordTraffic",
      ]);
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]))
);
