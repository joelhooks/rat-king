import { isBuiltin } from "node:module";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import type { Node } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast/is";
import { visitEachChild } from "typescript/unstable/ast/visitor";
import { API } from "typescript/unstable/sync";
import { expect } from "vitest";

import manifest from "../package.json" with { type: "json" };

const moduleExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

const importArgument = (node: Node) => {
  if (isImportDeclaration(node) || isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }

  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return node.moduleReference.expression;
  }

  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }

  if (
    isCallExpression(node) &&
    node.expression.kind === SyntaxKind.ImportKeyword
  ) {
    return node.arguments[0];
  }

  return null;
};

const declared = new Set([
  ...Object.keys(manifest.dependencies),
  ...Object.keys(
    "peerDependencies" in manifest ? (manifest.peerDependencies ?? {}) : {}
  ),
]);

const isDependency = (specifier: string) => {
  const name = specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

  return (
    declared.has(name) ||
    (specifier.startsWith("node:") && isBuiltin(specifier))
  );
};

const scanImports = (files: readonly string[]) => {
  const api = new API();
  const imports: { file: string; specifier: string | null }[] = [];

  try {
    using snapshot = api.updateSnapshot({ openFiles: [...files] });

    for (const file of files) {
      const source = snapshot
        .getDefaultProjectForFile(file)
        ?.program.getSourceFile(file);

      if (!source) {
        throw new Error(`Could not parse ${file}`);
      }

      const walk = (node: Node) => {
        const argument = importArgument(node);

        if (argument) {
          const specifier =
            isStringLiteral(argument) ||
            isNoSubstitutionTemplateLiteral(argument)
              ? argument.text
              : null;

          imports.push({ file, specifier });
        }

        return visitEachChild(node, walk);
      };

      walk(source);
    }

    return imports;
  } finally {
    api.close();
  }
};

it.effect(
  "keeps all source imports inside the installable package or its dependencies",
  () =>
    Effect.gen(function* packageBoundary() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(path.join(import.meta.dirname, ".."));

      const files = yield* fs.glob("src/**/*", { dot: true, root });

      const patterns = manifest.files.flatMap((entry) =>
        entry.startsWith("!") ? [] : [entry, `${entry}/**`]
      );

      const exclude = manifest.files
        .filter((entry) => entry.startsWith("!"))
        .map((entry) => entry.slice(1));

      const matches = yield* Effect.all(
        patterns.map((pattern) =>
          fs.glob(pattern, { dot: true, exclude, root })
        )
      );

      const shipped = new Set(
        matches.flat().map((name) => path.join(root, name))
      );

      const issues: string[] = [];

      for (const { file, specifier } of scanImports(
        files
          .filter((name) => moduleExtension.test(name))
          .map((name) => path.join(root, name))
      )) {
        const label = path.relative(root, file);

        if (specifier === null) {
          issues.push(`${label}: import specifier must be a string literal`);
        } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
          const resolved = path.join(path.dirname(file), specifier);
          const target = path.relative(root, resolved);

          if (
            target === ".." ||
            target.startsWith(`..${path.sep}`) ||
            path.isAbsolute(target)
          ) {
            issues.push(
              `${label}: ${JSON.stringify(specifier)} resolves outside packages/alchemy-nest`
            );
          } else if (!shipped.has(resolved)) {
            issues.push(
              `${label}: ${JSON.stringify(specifier)} does not resolve to a file covered by package.json files`
            );
          } else if (
            (yield* fs.lstat(resolved)).type !== "File" ||
            (yield* fs.realPath(resolved)) !== resolved
          ) {
            issues.push(
              `${label}: ${JSON.stringify(specifier)} is not a regular, non-symlinked package file`
            );
          }
        } else if (!isDependency(specifier)) {
          issues.push(
            `${label}: ${JSON.stringify(specifier)} is not a dependency, peer dependency, or node: builtin`
          );
        }
      }

      expect(issues).toEqual([]);
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]))
);
