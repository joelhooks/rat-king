import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  ConfigProvider,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { AgentName } from "../src/name.ts";
import {
  deriveRecord,
  enrolledName,
  enrolThread,
  isThreadName,
  projectSlug,
} from "../src/t3-enrollment.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}$/u));

const Tail = Schema.String.check(
  Schema.isPattern(/^-[0-9a-f]{4}-[0-9a-f]{12}$/u)
);

const Slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,10}$/u));

const Pad = Schema.Literals(["", " ", "\t", "  \n"]);

const Layout = Schema.Literals(["git", "worktree", "muster"]);

const withHome = (home: string) =>
  Effect.provide(
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))
  );

const seats = (home: string) => `${home}/.local/state/rats-nest/t3-seats`;

const project = Effect.fn("Test.project")(function* project(
  layout: typeof Layout.Type,
  base: string,
  slug: string
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* fs.makeTempDirectoryScoped();
  const root = `${temp}/${base}`;

  yield* fs.makeDirectory(`${root}/.git/worktrees/side`, { recursive: true });
  yield* fs.makeDirectory(`${root}/src/deep`, { recursive: true });
  yield* fs.writeFileString(`${root}/.git/worktrees/side/commondir`, "../..\n");

  const worktree = `${temp}/elsewhere/side`;

  yield* fs.makeDirectory(`${worktree}/pkg`, { recursive: true });
  yield* fs.writeFileString(
    `${worktree}/.git`,
    `gitdir: ${root}/.git/worktrees/side\n`
  );

  if (layout === "muster") {
    yield* fs.makeDirectory(`${root}/.brain/data/muster`, { recursive: true });
    yield* fs.writeFileString(
      `${root}/.brain/data/muster/project.json`,
      JSON.stringify({
        agents: [
          { name: "worker", role: "worker", state: "running" },
          {
            name: "old-desk",
            role: "desk",
            state: "closed",
            updatedAt: "2026-11-29T00:00:00.000Z",
          },
          {
            name: "live-desk",
            role: "desk",
            state: "running",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        ],
        slug,
      })
    );
  }

  return {
    cwd: layout === "git" ? `${root}/src/deep` : `${worktree}/pkg`,
    desk:
      layout === "muster" ? Option.some(`${slug}/live-desk`) : Option.none(),
    slug: layout === "muster" ? slug : base,
  };
});

it.effect.prop(
  "a thread's name is the main repo's slug plus t3- and its first 8 hex, from a checkout, a linked worktree or a Muster slug, with or without mcp: and surrounding whitespace",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Pad),
    Arbitrary.schema(Layout),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Slug),
  ],
  ([hex, tail, prefixed, pad, layout, base, slug]) =>
    Effect.gen(function* derivation() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const bare = `${prefixed ? "mcp:" : ""}${hex}${tail}`;
      const where = yield* project(layout, base, slug);

      const record = yield* enrolThread(`${pad}${bare}${pad}`, where.cwd).pipe(
        withHome(home)
      );

      const name = `${where.slug}/t3-${hex.toLowerCase()}`;

      expect(record).toMatchObject({
        lane: "t3",
        name,
        project: where.slug,
        row: `t3-${hex.toLowerCase()}`,
      });
      expect(Option.fromNullishOr(record.desk)).toEqual(where.desk);
      expect(yield* enrolledName(bare).pipe(withHome(home))).toEqual(
        Option.some(name)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 } }
);

it.effect.prop(
  "a cwd outside any git repo, or in a repo rooted at $HOME, is refused and nothing is written",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([hex, tail, homeRepo]) =>
    Effect.gen(function* refusedCwd() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const cwd = `${home}/scratch/inner`;

      yield* fs.makeDirectory(cwd, { recursive: true });

      if (homeRepo) {
        yield* fs.makeDirectory(`${home}/.git`);
      }

      const result = yield* enrolThread(`${hex}${tail}`, cwd).pipe(
        withHome(home),
        Effect.result
      );

      expect(Result.isFailure(result) && result.failure.reason).toContain(
        homeRepo ? "rooted at $HOME" : "not inside a git repo"
      );
      expect(yield* fs.exists(seats(home))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const Folder = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/u)
);

it.effect.prop(
  "folder names with uppercase, dots, spaces, hyphens, leading digits or great length become a valid project segment keeping every letter and digit in order",
  [Arbitrary.schema(Folder)],
  ([folder]) =>
    Effect.sync(() => {
      const slug = projectSlug(folder);

      expect(Schema.is(AgentName)(`${slug}/t3-00000000`)).toBe(true);
      expect(slug.replaceAll("-", "")).toBe(
        folder.toLowerCase().replaceAll(/[^a-z0-9]/gu, "")
      );
      expect(projectSlug(slug)).toBe(slug);
    }),
  { arbitrary: { runs: 200 } }
);

it.effect.prop(
  "enrollment lands as a 0600 file in a 0700 folder, a second call returns the same record, and deriving alone writes nothing",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, base]) =>
    Effect.gen(function* modes() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const thread = `mcp:${hex}${tail}`;
      const where = yield* project("git", base, base);

      const derived = yield* deriveRecord(thread, where.cwd).pipe(
        withHome(home)
      );

      expect(derived.enrolled).toBe(false);
      expect(yield* fs.exists(seats(home))).toBe(false);

      const first = yield* enrolThread(thread, where.cwd).pipe(withHome(home));
      const again = yield* enrolThread(thread, where.cwd).pipe(withHome(home));

      const folder = yield* fs.stat(seats(home));
      const file = yield* fs.stat(`${seats(home)}/${thread}.json`);

      expect(folder.mode % 0o1000).toBe(0o700);
      expect(file.mode % 0o1000).toBe(0o600);
      expect(again).toEqual(first);
      expect(first.name).toBe(derived.record.name);
      expect(
        (yield* fs.readDirectory(seats(home))).filter((entry) =>
          entry.endsWith(".tmp")
        )
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 15 } }
);

it.live.prop(
  "two threads sharing their first 8 hex that enrol at once: exactly one gets the name, the other is refused",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
  ],
  ([hex, one, two, base]) =>
    Effect.gen(function* collision() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);

      const results = yield* Effect.all(
        [`${hex}${one}`, `mcp:${hex}${two}`].map((thread) =>
          enrolThread(thread, where.cwd).pipe(withHome(home), Effect.result)
        ),
        { concurrency: "unbounded" }
      );

      const refusals = results.flatMap((result) =>
        Result.isFailure(result) ? [result.failure.reason] : []
      );

      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain("already belongs to another T3 thread");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "a name once held by a retired thread is never handed to a new one",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
  ],
  ([hex, old, fresh, base]) =>
    Effect.gen(function* retired() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);
      const folder = `${seats(home)}/retired`;

      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      yield* fs.chmod(seats(home), 0o700);
      yield* fs.chmod(folder, 0o700);
      yield* fs.writeFileString(
        `${folder}/${hex}${old}.json`,
        JSON.stringify({
          enrolledAt: "2026-11-01T00:00:00.000Z",
          lane: "t3",
          name: `${base}/t3-${hex.toLowerCase()}`,
          project: base,
          row: `t3-${hex.toLowerCase()}`,
        }),
        { mode: 0o600 }
      );

      const result = yield* enrolThread(`${hex}${fresh}`, where.cwd).pipe(
        withHome(home),
        Effect.result
      );

      expect(Result.isFailure(result) && result.failure.reason).toContain(
        "a retired thread held this name"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const Extra = Schema.String.check(Schema.isPattern(/^[0-9a-z-]{1,6}$/u));

it.effect.prop(
  "only a row of exactly t3- plus 8 lowercase hex digits counts as a thread name",
  [Arbitrary.schema(Hex), Arbitrary.schema(Extra), Arbitrary.schema(Slug)],
  ([hex, extra, base]) =>
    Effect.sync(() => {
      const lower = hex.toLowerCase();

      expect(isThreadName(`${base}/t3-${lower}`)).toBe(true);
      expect(isThreadName(`${base}/t3-${lower}${extra}`)).toBe(false);
      expect(isThreadName(`${base}/t3-${lower.slice(1)}`)).toBe(false);
      expect(isThreadName(`${base}/t3-${extra}`)).toBe(
        /^[0-9a-f]{8}$/u.test(extra)
      );
    }),
  { arbitrary: { runs: 100 } }
);
