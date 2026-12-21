import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  normalizeScopePath,
  ScopePath,
  scopePathsOverlap,
} from "../src/scope-path.ts";

const PatternSegment = Schema.Literals(["a", "b", "*", "a*", "*b", "**"]);

const Pattern = Schema.NonEmptyArray(PatternSegment).check(
  Schema.isMaxLength(3)
);

const universeSegments = ["a", "b", "ab", "ba", "x"];

const deeper = (paths: readonly (readonly string[])[]) =>
  paths.flatMap((path) =>
    universeSegments.map((segment) => [...path, segment])
  );

const depth1 = universeSegments.map((segment) => [segment]);

const depth2 = deeper(depth1);

const depth3 = deeper(depth2);

const depth4 = deeper(depth3);

const universe = [
  ...depth1,
  ...depth2,
  ...depth3,
  ...depth4,
  ...deeper(depth4),
];

const segmentMatches = (pattern: string, segment: string) =>
  new RegExp(`^${pattern.replaceAll("*", ".*")}$`, "u").test(segment);

const matchesAll = (
  pattern: readonly string[],
  path: readonly string[]
): boolean => {
  const [head, ...tail] = pattern;

  if (head === undefined) {
    return path.length === 0;
  }

  if (head === "**") {
    return (
      matchesAll(tail, path) ||
      (path.length > 0 && matchesAll(pattern, path.slice(1)))
    );
  }

  const [segment, ...rest] = path;

  return (
    segment !== undefined &&
    segmentMatches(head, segment) &&
    matchesAll(tail, rest)
  );
};

const claims = (pattern: readonly string[], path: readonly string[]) =>
  pattern.every((segment) => segment === "**") ||
  path.some((_, index) => matchesAll(pattern, path.slice(0, index + 1)));

const pathOf = (segments: readonly string[]) =>
  ScopePath.make(segments.join("/"));

it.prop(
  "glob overlap is exactly the existence of a path both scopes claim",
  [Pattern, Pattern],
  ([left, right]) => {
    const witness = universe.some(
      (path) => claims(left, path) && claims(right, path)
    );

    expect(scopePathsOverlap(pathOf(left), pathOf(right))).toBe(witness);
  }
);

it.prop(
  "normalization is idempotent and never changes what a scope conflicts with",
  [Pattern, Pattern],
  ([left, right]) => {
    const normal = normalizeScopePath(pathOf(left));

    expect(normalizeScopePath(normal)).toBe(normal);

    expect(scopePathsOverlap(normal, pathOf(right))).toBe(
      scopePathsOverlap(pathOf(left), pathOf(right))
    );
  }
);

const Name = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,11}$/u));

it.prop(
  "a directory claims everything beneath it, siblings stay disjoint and a repo-wide star claims every path",
  [Name, Name, Name, Name],
  ([root, left, right, file]) => {
    const beneath = ScopePath.make(`${root}/${left}/src/${file}.ts`);

    expect(
      scopePathsOverlap(ScopePath.make(`${root}/${left}/**`), beneath)
    ).toBe(true);

    expect(scopePathsOverlap(ScopePath.make(`${root}/${left}`), beneath)).toBe(
      true
    );

    expect(scopePathsOverlap(ScopePath.make("*"), beneath)).toBe(true);

    expect(
      scopePathsOverlap(ScopePath.make(`${root}/${right}/**`), beneath)
    ).toBe(left === right);
  }
);

it.prop(
  "scope paths refuse parent traversal, absolute paths and empty segments",
  [Name],
  ([name]) => {
    expect(Schema.is(ScopePath)(name)).toBe(true);

    for (const unsafe of [
      `../${name}`,
      `${name}/..`,
      `${name}/./x`,
      `/${name}`,
      `${name}//x`,
      `${name}/`,
      `${name}\\x`,
    ]) {
      expect(Schema.is(ScopePath)(unsafe)).toBe(false);
    }
  }
);
