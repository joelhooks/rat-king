/* oxlint-disable eslint/no-redeclare -- ScopePath is a Schema and its inferred branded type. */
import { Schema } from "effect";

export const ScopePath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(
    /^(?!(?:.*\/)?\.\.?(?:\/|$))[\w.@+=,~%*-]+(?:\/[\w.@+=,~%*-]+)*$/u
  )
).pipe(Schema.brand("ScopePath"));

export type ScopePath = typeof ScopePath.Type;

const globstar = "**";

const segmentOf = (segment: string) =>
  /^\*{2,}$/u.test(segment) ? globstar : segment.replaceAll(/\*+/gu, "*");

const segmentsOf = (path: string): readonly string[] =>
  path
    .split("/")
    .map(segmentOf)
    .filter(
      (segment, index, all) =>
        segment !== globstar || all[index - 1] !== globstar
    );

export const normalizeScopePath = (path: ScopePath): ScopePath => {
  const segments = [...segmentsOf(path)];

  while (segments.length > 1 && segments.at(-1) === globstar) {
    segments.pop();
  }

  const joined = segments.join("/");

  return ScopePath.make(joined === "*" ? globstar : joined);
};

const intersects = <A>(
  left: readonly A[],
  right: readonly A[],
  isStar: (value: A) => boolean,
  same: (a: A, b: A) => boolean
) => {
  const width = right.length + 1;
  const table = Array.from({ length: (left.length + 1) * width }, () => false);
  const at = (i: number, j: number) => table[i * width + j] === true;
  table[left.length * width + right.length] = true;

  for (let i = left.length; i >= 0; i -= 1) {
    for (let j = right.length; j >= 0; j -= 1) {
      const l = left[i];
      const r = right[j];

      if (l !== undefined && isStar(l)) {
        table[i * width + j] =
          at(i + 1, j) || (r !== undefined && at(i, j + 1));
      } else if (r !== undefined && isStar(r)) {
        table[i * width + j] =
          at(i, j + 1) || (l !== undefined && at(i + 1, j));
      } else if (l !== undefined && r !== undefined) {
        table[i * width + j] = same(l, r) && at(i + 1, j + 1);
      }
    }
  }

  return at(0, 0);
};

const segmentsIntersect = (left: string, right: string) =>
  intersects(
    left.split(""),
    right.split(""),
    (char) => char === "*",
    (a, b) => a === b
  );

export const scopePathsOverlap = (left: ScopePath, right: ScopePath) =>
  intersects(
    [...segmentsOf(left), globstar],
    [...segmentsOf(right), globstar],
    (segment) => segment === globstar,
    segmentsIntersect
  );

export const ScopePaths = Schema.NonEmptyArray(ScopePath).check(
  Schema.isMaxLength(64)
);

export type ScopePaths = typeof ScopePaths.Type;

export const canonicalScopePaths = (paths: ScopePaths): ScopePaths => {
  const [first, ...rest] = [
    ...new Set(paths.map(normalizeScopePath)),
  ].toSorted();

  return first === undefined ? paths : [first, ...rest];
};

export const sameScopePaths = (left: ScopePaths, right: ScopePaths) => {
  const a = canonicalScopePaths(left);
  const b = canonicalScopePaths(right);

  return a.length === b.length && a.every((path, index) => path === b[index]);
};

export const scopeOverlaps = (held: ScopePaths, requested: ScopePaths) =>
  held.flatMap((heldPath) =>
    requested
      .filter((requestedPath) => scopePathsOverlap(heldPath, requestedPath))
      .map((requestedPath) => ({ held: heldPath, requested: requestedPath }))
  );
