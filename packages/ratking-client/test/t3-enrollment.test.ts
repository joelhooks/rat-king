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

import { enrolledName, enrolThread } from "../src/t3-enrollment.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}$/u));

const Tail = Schema.String.check(
  Schema.isPattern(/^-[0-9a-f]{4}-[0-9a-f]{12}$/u)
);

const Slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,10}$/u));

const Layout = Schema.Literals(["git", "plain", "muster"]);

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
  const cwd = layout === "plain" ? root : `${root}/src/deep`;

  yield* fs.makeDirectory(cwd, { recursive: true });

  if (layout !== "plain") {
    yield* fs.makeDirectory(`${root}/.git`);
  }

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
    cwd,
    desk:
      layout === "muster" ? Option.some(`${slug}/live-desk`) : Option.none(),
    slug: layout === "muster" ? slug : base,
  };
});

it.effect.prop(
  "a thread's name is its project slug plus t3- and the first 8 hex of its id, with or without the mcp: prefix, from a git root, a plain cwd or a Muster slug",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Layout),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Slug),
  ],
  ([hex, tail, prefixed, layout, base, slug]) =>
    Effect.gen(function* derivation() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const thread = `${prefixed ? "mcp:" : ""}${hex}${tail}`;
      const where = yield* project(layout, base, slug);

      const record = yield* enrolThread(thread, where.cwd).pipe(withHome(home));

      const name = `${where.slug}/t3-${hex.toLowerCase()}`;

      expect(record).toMatchObject({
        lane: "t3",
        name,
        project: where.slug,
        row: `t3-${hex.toLowerCase()}`,
      });
      expect(Option.fromNullishOr(record.desk)).toEqual(where.desk);
      expect(yield* enrolledName(thread).pipe(withHome(home))).toEqual(
        Option.some(name)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 } }
);

it.effect.prop(
  "enrollment lands as a 0600 file in a 0700 folder and a second call returns the same record",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, base]) =>
    Effect.gen(function* modes() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const thread = `mcp:${hex}${tail}`;
      const where = yield* project("git", base, base);

      const first = yield* enrolThread(thread, where.cwd).pipe(withHome(home));
      const again = yield* enrolThread(thread, where.cwd).pipe(withHome(home));

      const folder = yield* fs.stat(seats(home));
      const file = yield* fs.stat(`${seats(home)}/${thread}.json`);

      expect(folder.mode % 0o1000).toBe(0o700);
      expect(file.mode % 0o1000).toBe(0o600);
      expect(again).toEqual(first);
      expect(
        (yield* fs.readDirectory(seats(home))).filter((entry) =>
          entry.endsWith(".tmp")
        )
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 15 } }
);

it.effect.prop(
  "two threads whose ids share their first 8 hex never share a name: the second is refused",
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

      yield* enrolThread(`${hex}${one}`, where.cwd).pipe(withHome(home));

      const second = yield* enrolThread(`mcp:${hex}${two}`, where.cwd).pipe(
        withHome(home),
        Effect.result
      );

      expect(Result.isFailure(second) && second.failure.reason).toContain(
        "already belongs to another T3 thread"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);
