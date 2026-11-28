import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  clampKeep,
  pinnedShas,
  planRetention,
} from "../../../stacks/nest/ship-prune.ts";
import type {
  ReleaseEntry,
  ReleaseReceipt,
} from "../../../stacks/nest/ship-prune.ts";

const int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const base = int(1, 500);

const sha = (n: number) => n.toString(16).padStart(40, "0");

const entry = (n: number, mtime: number): ReleaseEntry => ({
  kind: "directory",
  mtime,
  name: sha(n),
});

const log = (n: number, mtime: number): ReleaseEntry => ({
  kind: "file",
  mtime,
  name: `${sha(n)}.install.log`,
});

const empty = { attempt: "", sha: "" };

it.prop(
  "release retention cannot be configured below two",
  [int(-1000, 1)],
  ([keep]) => {
    expect(clampKeep(keep)).toBe(2);
  }
);

it.prop(
  "release retention cannot be configured above twenty",
  [int(21, 1000)],
  ([keep]) => {
    expect(clampKeep(keep)).toBe(20);
  }
);

it.prop(
  "repeated success receipts do not displace the prior distinct rollback target",
  [base, int(2, 20)],
  ([n, repeats]) => {
    const receipts: ReleaseReceipt[] = [
      { result: "success", sha: sha(n) },
      ...Array.from({ length: repeats }, () => ({
        result: "success" as const,
        sha: sha(n + 1),
      })),
      { result: "failed", sha: sha(n + 2) },
    ];

    expect(pinnedShas(receipts, { ...empty, sha: sha(n + 3) })).toEqual(
      new Set([sha(n), sha(n + 1), sha(n + 3)])
    );
  }
);

it.prop(
  "a receipt recency tie-break is based on the last receipt, ahead of directory mtime",
  [base, base],
  ([n, age]) => {
    const entries = [
      entry(n, age + 2),
      entry(n + 1, age + 1),
      entry(n + 2, age),
    ];

    const receipts: ReleaseReceipt[] = [
      { result: "failed", sha: sha(n + 2) },
      { result: "deferred", sha: sha(n + 1) },
      { result: "failed", sha: sha(n + 2) },
    ];

    expect(planRetention(entries, receipts, empty, 2).remove).toEqual([sha(n)]);
  }
);

it.prop(
  "for releases without receipts the latest touch of either the directory or its install log counts",
  [base, base],
  ([n, age]) => {
    const entries = [
      entry(n, age + 2),
      entry(n + 1, age + 1),
      entry(n + 2, age),
      log(n + 2, age + 3),
    ];

    expect(planRetention(entries, [], empty, 2).remove).toEqual([sha(n + 1)]);
  }
);

it.prop(
  "equal unticketed mtimes favor lower SHAs, independent of filesystem listing order",
  [base, base],
  ([n, age]) => {
    const entries = [entry(n + 2, age), entry(n + 1, age), entry(n, age)];
    expect(planRetention(entries, [], empty, 2).remove).toEqual([sha(n + 2)]);
  }
);

it.prop(
  "old pinned install logs survive even after twenty younger install logs",
  [base, int(21, 40)],
  ([n, count]) => {
    const logs = Array.from({ length: count + 1 }, (_, index) =>
      log(n + index, index)
    );

    const expected = logs.slice(1, -20).map(({ name }) => name);
    expect(
      planRetention(logs, [], { ...empty, sha: sha(n) }, 20).remove
    ).toEqual(expected);
  }
);

it.prop(
  "the release retention quota is not consumed by newer SHAs that only have logs",
  [base, int(3, 20)],
  ([n, count]) => {
    const entries = [
      entry(n, 1),
      entry(n + 1, 2),
      entry(n + 2, 3),
      ...Array.from({ length: count }, (_, index) =>
        log(n + 3 + index, index + 5)
      ),
    ];

    expect(planRetention(entries, [], empty, 2).remove).toContain(sha(n));
    expect(planRetention(entries, [], empty, 2).remove).not.toContain(
      sha(n + 1)
    );
  }
);

it.prop(
  "owned trash is neither a new removal candidate nor an unknown entry",
  [base],
  ([n]) => {
    const entries: ReleaseEntry[] = [
      { kind: "directory", mtime: n, name: `.trash-${n}-abcdef` },
      { kind: "file", mtime: n, name: ".metadata_never_index" },
      { kind: "file", mtime: n, name: `.trash-${n}-ABC` },
    ];

    expect(planRetention(entries, [], empty, 2)).toEqual({
      remove: [],
      unknown: [`.trash-${n}-ABC`],
    });
  }
);
