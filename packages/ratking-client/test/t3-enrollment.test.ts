import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  ConfigProvider,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { harness } from "../../pi-ratking/test/harness.ts";
import { AgentName, secretName } from "../src/name.ts";
import { SecretStore } from "../src/secrets.ts";
import {
  deriveRecord,
  enrolAndMint,
  enrolledName,
  enrolThread,
  isThreadName,
  markThreadGone,
  projectSlug,
  standingOf,
  Standings,
  stillMinting,
  T3EnrollmentError,
} from "../src/t3-enrollment.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}$/u));

const Tail = Schema.String.check(
  Schema.isPattern(/^-[0-9a-f]{4}-[0-9a-f]{12}$/u)
);

const Slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,10}$/u));

const Pad = Schema.Literals(["", " ", "\t", "  \n"]);

const Layout = Schema.Literals(["git", "worktree", "muster"]);

it.prop(
  "future and unparseable enrollments never report minting",
  [Arbitrary.schema(Slug)],
  ([slug]) => {
    const thread = "01234567-0123-0123-0123-0123456789ab";

    for (const enrolledAt of ["bad date", "2026-01-01T00:00:00.001Z"]) {
      const record = {
        enrolledAt,
        lane: "t3",
        name: `${slug}/t3-01234567`,
        project: slug,
        row: "t3-01234567",
      };

      expect(
        stillMinting(Standings.Active({ record, thread }), Date.UTC(2026, 0, 1))
      ).toBe(false);
    }
  }
);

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
  "the local T3 workspace wins over cwd, with an actionable refusal if neither source resolves a project",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([hex, slug, v2]) =>
    Effect.gen(function* projectFromThread() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();

      const workspace = yield* project(
        "muster",
        "different-checkout-name",
        slug
      );

      const thread = `mcp:${hex}`;
      const cwd = `${home}/.t3/userdata/attachments`;

      yield* fs.makeDirectory(cwd, { recursive: true });

      const expected = yield* deriveRecord(thread, workspace.cwd).pipe(
        withHome(home)
      );

      yield* Effect.sync(() => {
        const table = v2
          ? "orchestration_v2_projection_threads"
          : "projection_threads";

        const db = new DatabaseSync(`${home}/.t3/userdata/statev2.sqlite`);

        try {
          db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT);
            CREATE TABLE ${table} (thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT)`);
          db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL)").run(
            "fixture",
            workspace.cwd
          );
          db.prepare(`INSERT INTO ${table} VALUES (?, ?, NULL)`).run(
            thread,
            "fixture"
          );
        } finally {
          db.close();
        }
      });

      expect(
        yield* enrolThread(thread, cwd).pipe(withHome(home))
      ).toMatchObject({ name: expected.record.name, project: slug });

      const unrelated = yield* project("git", "other-project", "other-project");

      expect(
        (yield* deriveRecord(thread, unrelated.cwd).pipe(withHome(home))).record
          .name
      ).toBe(expected.record.name);

      const refusal = yield* enrolThread(`${thread}-unknown`, cwd).pipe(
        withHome(home),
        Effect.flip
      );

      expect(refusal.reason).toContain(
        "T3's local database could not resolve a project workspace"
      );
      expect(refusal.reason).toContain(
        `Cwd fallback failed: ${cwd} is not inside a git repo`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "a bare, mcp: or mcp:launch: thread enrols as the project slug plus t3- and its first 8 hex, including from worktrees and with surrounding whitespace",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Schema.Literals(["", "mcp:", "mcp:launch:"])),
    Arbitrary.schema(Pad),
    Arbitrary.schema(Layout),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Slug),
  ],
  ([hex, tail, prefix, pad, layout, base, slug]) =>
    Effect.gen(function* derivation() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const thread =
        prefix === "mcp:launch:"
          ? `${prefix}${hex.repeat(8)}`
          : `${prefix}${hex}${tail}`;

      const where = yield* project(layout, base, slug);

      const record = yield* enrolThread(
        `${pad}${thread}${pad}`,
        where.cwd
      ).pipe(withHome(home));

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
  "T3 forks, imports, app-owned delegated siblings and novel IDs have stable rows derived from the full ID",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.gen(function* hashedThreads() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const where = yield* project("git", slug, slug);

      const uuid = `${hex}-0000-4000${tail}`;

      const delegated = `thread:delegated-task:command%3Amcp%3A${uuid}%3Adelegate-task%3A`;

      for (const thread of [
        `mcp:${uuid}:fork`,
        `thread:import:${hex.repeat(4)}`,
        `thread:provider:acp:provider-instance:acp:native-thread:${uuid}`,
        `thread:mcp:scope:request:0`,
        `thread:project:demo:${uuid}`,
        `${delegated}one`,
        `${delegated}two`,
        `future/shape:${uuid}`,
      ]) {
        const bytes = yield* Effect.promise(
          crypto.subtle.digest.bind(
            crypto.subtle,
            "SHA-256",
            new TextEncoder().encode(thread)
          )
        );

        const digest = yield* Schema.encodeEffect(Schema.Uint8ArrayFromHex)(
          new Uint8Array(bytes)
        );

        const expected = `${where.slug}/t3-${digest.slice(0, 12)}`;

        const record = yield* enrolThread(thread, where.cwd).pipe(
          withHome(home)
        );

        expect(record.name).toBe(expected);

        expect(yield* enrolledName(thread).pipe(withHome(home))).toEqual(
          Option.some(expected)
        );

        expect(yield* standingOf(expected).pipe(withHome(home))).toEqual(
          Standings.Active({ record, thread })
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "provider-native subagents cannot mint a Rat King identity or borrow their parent's signer",
  [Arbitrary.schema(Hex), Arbitrary.schema(Slug)],
  ([hex, slug]) =>
    Effect.gen(function* nativeChild() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const where = yield* project("git", slug, slug);

      const failure = yield* enrolThread(
        `thread:subagent:${hex.repeat(2)}`,
        where.cwd
      ).pipe(withHome(home), Effect.flip);

      expect(failure.reason).toContain(
        "Have the parent thread send the message itself"
      );

      expect(yield* fs.exists(seats(home))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "retirement preserves standing and refuses reuse; a new T3 fork derives its own identity",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.gen(function* retireAndFork() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const where = yield* project("git", slug, slug);

      const id = `mcp:${hex}${tail}`;

      const changed = hex.toLowerCase().startsWith("a")
        ? `b${hex.slice(1)}`
        : `a${hex.slice(1)}`;

      const forkId = `mcp:${changed}${tail}`;

      const record = yield* enrolThread(id, where.cwd).pipe(withHome(home));

      const fork = yield* enrolThread(forkId, where.cwd).pipe(withHome(home));

      expect(fork.name).not.toBe(record.name);
      yield* markThreadGone(id, record.row).pipe(withHome(home));
      expect(yield* standingOf(record.name).pipe(withHome(home))).toEqual(
        Standings.Gone({ record, thread: id })
      );
      expect(yield* enrolledName(id).pipe(withHome(home))).toEqual(
        Option.none()
      );
      expect(
        Result.isFailure(
          yield* enrolThread(id, where.cwd).pipe(withHome(home), Effect.result)
        )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "an unreadable council seat fences its 12-hex name",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.gen(function* councilSeat() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const folder = seats(home);

      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      yield* fs.writeFileString(`${folder}/mcp:${hex}${tail}.json`, "invalid", {
        mode: 0o600,
      });

      const outcome = yield* standingOf(`${slug}/t3-${tail.slice(-12)}`).pipe(
        withHome(home),
        Effect.result
      );

      expect(
        Result.isFailure(outcome) &&
          Schema.is(T3EnrollmentError)(outcome.failure) &&
          outcome.failure.reason
      ).toContain("standing");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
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
  "a short-hash collision cannot adopt the key of a different thread",
  [Arbitrary.schema(Hex), Arbitrary.schema(Slug)],
  ([hex, slug]) =>
    Effect.gen(function* shortHashCollision() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const where = yield* project("git", slug, slug);

      const candidate = `future/${hex}`;

      const other = `mcp:${hex}`;

      const derived = yield* deriveRecord(candidate, where.cwd).pipe(
        withHome(home)
      );

      yield* fs.makeDirectory(seats(home), { mode: 0o700, recursive: true });

      yield* fs.writeFileString(
        `${seats(home)}/${other}.json`,
        JSON.stringify(derived.record),
        { mode: 0o600 }
      );

      const failure = yield* enrolThread(candidate, where.cwd).pipe(
        withHome(home),
        Effect.flip
      );

      expect(failure.reason).toContain("already belongs to another T3 thread");

      expect(yield* enrolledName(candidate).pipe(withHome(home))).toEqual(
        Option.none()
      );

      expect(
        yield* standingOf(derived.record.name).pipe(withHome(home))
      ).toEqual(Standings.Active({ record: derived.record, thread: other }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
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
  "only t3- rows with 8 or 12 lowercase hex digits count as thread names",
  [Arbitrary.schema(Hex), Arbitrary.schema(Extra), Arbitrary.schema(Slug)],
  ([hex, extra, base]) =>
    Effect.sync(() => {
      const lower = hex.toLowerCase();

      expect(isThreadName(`${base}/t3-${lower}`)).toBe(true);
      expect(isThreadName(`${base}/t3-${lower}${extra}`)).toBe(
        /^[0-9a-f]{4}$/u.test(extra)
      );
      expect(isThreadName(`${base}/t3-${lower.slice(1)}`)).toBe(false);
    }),
  { arbitrary: { runs: 100 } }
);

const agentRow = (index: number) => ({
  brief: null,
  clone: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  cwd: `/work/${index}`,
  delivery: "proven",
  lane: `lane-${index % 17}`,
  machine: "local",
  name: `worker-${index}`,
  owner: `owner-${index}`,
  pane: null,
  restarts: index % 3,
  role: "worker",
  sessionId: `session-${index}`,
  side: null,
  state: index % 2 === 0 ? "running" : "closed",
  updatedAt: `2026-11-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
});

const DeskCase = Schema.Literals(["preferred", "latest"]);

it.effect.prop(
  "a real-shaped 457-row Muster file with extra fields and one malformed row still yields its slug and desk; side desks are skipped and <project>-desk wins",
  [
    Arbitrary.schema(Slug),
    Arbitrary.schema(DeskCase),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 456, minimum: 0 }))
    ),
  ],
  ([slug, deskCase, broken]) =>
    Effect.gen(function* muster() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = `${yield* fs.makeTempDirectoryScoped()}/checkout`;

      yield* fs.makeDirectory(`${root}/.git`, { recursive: true });
      yield* fs.makeDirectory(`${root}/.brain/data/muster`, {
        recursive: true,
      });

      const agents: unknown[] = Array.from({ length: 457 }, (_, index) =>
        agentRow(index)
      );

      agents[broken] = { name: 7, role: ["desk"] };

      agents.push(
        {
          ...agentRow(900),
          name: "side-desk",
          role: "desk",
          side: "review",
          state: "running",
          updatedAt: "2026-11-30T00:00:00.000Z",
        },
        {
          ...agentRow(901),
          name: "recent-desk",
          role: "desk",
          state: "running",
          updatedAt: "2026-11-29T00:00:00.000Z",
        }
      );

      if (deskCase === "preferred") {
        agents.push({
          ...agentRow(902),
          name: `${slug}-desk`,
          role: "desk",
          state: "closed",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      }

      yield* fs.writeFileString(
        `${root}/.brain/data/muster/project.json`,
        JSON.stringify({ agents, label: "Shaped", slug, version: 1 })
      );

      const record = yield* enrolThread(
        "0123abcd-0000-4000-8000-000000000000",
        root
      ).pipe(withHome(home));

      expect(record.project).toBe(slug);
      expect(record.desk).toBe(
        deskCase === "preferred"
          ? `${slug}/${slug}-desk`
          : `${slug}/recent-desk`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a submodule's gitdir pointer without commondir names the submodule's own work tree",
  [Arbitrary.schema(Slug), Arbitrary.schema(Slug)],
  ([outer, inner]) =>
    Effect.gen(function* submodule() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = `${yield* fs.makeTempDirectoryScoped()}/${outer}`;

      yield* fs.makeDirectory(`${root}/.git/modules/module-${inner}`, {
        recursive: true,
      });
      yield* fs.makeDirectory(`${root}/vendor/${inner}/src`, {
        recursive: true,
      });
      yield* fs.writeFileString(
        `${root}/vendor/${inner}/.git`,
        `gitdir: ../../.git/modules/module-${inner}\n`
      );

      const derived = yield* deriveRecord(
        "abcdef01-0000-4000-8000-000000000000",
        `${root}/vendor/${inner}/src`
      ).pipe(withHome(home));

      expect(derived.record.project).toBe(inner);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

const Damage = Schema.Literals(["mode", "json"]);

it.effect.prop(
  "an unreadable seat record whose thread could hold the name is a loud failure, never Unknown; one for another hex is ignored",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Damage),
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([hex, tail, slug, damage, retired, matching]) =>
    Effect.gen(function* unreadable() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const lower = hex.toLowerCase();
      const other = lower === "00000000" ? "11111111" : "00000000";
      const folder = retired ? `${seats(home)}/retired` : seats(home);
      const thread = `mcp:launch:${matching ? lower : other}${tail}`;

      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      yield* fs.chmod(seats(home), 0o700);
      yield* fs.chmod(folder, 0o700);
      yield* fs.writeFileString(
        `${folder}/${thread}.json`,
        damage === "json"
          ? "{not json"
          : JSON.stringify({
              enrolledAt: "2026-11-01T00:00:00.000Z",
              lane: "t3",
              name: `${slug}/t3-${lower}`,
              project: slug,
              row: `t3-${lower}`,
            })
      );
      yield* fs.chmod(
        `${folder}/${thread}.json`,
        damage === "mode" ? 0o644 : 0o600
      );

      const result = yield* standingOf(`${slug}/t3-${lower}`).pipe(
        withHome(home),
        Effect.result
      );

      if (matching) {
        expect(
          Result.isFailure(result) && JSON.stringify(result.failure)
        ).toContain(`${folder}/${thread}.json`);

        return;
      }

      expect(Result.isSuccess(result) && result.success._tag).toBe("Unknown");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a stale temp file left beside a seat record never blocks enrolment",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, base]) =>
    Effect.gen(function* staleTemp() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);
      const thread = `${hex}${tail}`;
      const file = `${seats(home)}/${thread}.json`;

      yield* fs.makeDirectory(seats(home), { mode: 0o700, recursive: true });
      yield* fs.chmod(seats(home), 0o700);
      yield* fs.writeFileString(`${file}.${process.pid}.tmp`, "stale");

      const record = yield* enrolThread(thread, where.cwd).pipe(withHome(home));

      expect(record.name).toBe(`${base}/t3-${hex.toLowerCase()}`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const unreachable = HttpClient.make((request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      Response.json({ error: "MailboxUnavailable" }, { status: 503 })
    )
  )
);

it.live.prop(
  "the CLI and a Pi reader minting one thread's name at once, from separate state folders, converge on a single key",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, base]) =>
    Effect.gen(function* converge() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);
      const thread = `mcp:${hex}${tail}`;
      const secrets = new Map<string, string>();
      const adds: string[] = [];

      const store = SecretStore.of({
        add: (key, value) =>
          Effect.sync(() => {
            adds.push(key);
          }).pipe(
            Effect.andThen(Effect.sleep("300 millis")),
            Effect.andThen(
              Effect.sync(() => {
                secrets.set(key, Redacted.value(value));
              })
            )
          ),
        exists: (key) => Effect.sync(() => secrets.has(key)),
        lease: (key) =>
          Effect.sync(() => Redacted.make(secrets.get(key) ?? "")),
      });

      const mint = Effect.gen(function* mintOnce() {
        const state = yield* fs.makeTempDirectoryScoped();

        return yield* enrolAndMint(thread, where.cwd).pipe(
          Effect.provide(
            Layer.merge(
              harness(state, unreachable, [], { secretStore: store }),
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { HOME: home } })
              )
            )
          )
        );
      });

      const minted = yield* Effect.all([mint, mint, mint], {
        concurrency: "unbounded",
      });

      const name = `${base}/t3-${hex.toLowerCase()}`;

      expect(adds).toEqual([secretName(name)]);
      expect(
        new Set(minted.map((each) => JSON.stringify(each.identity))).size
      ).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.effect.prop(
  "a hashed relay retirement preserves the raw ID and original record without a checkout",
  [Arbitrary.schema(Hex), Arbitrary.schema(Slug)],
  ([hex, slug]) =>
    Effect.gen(function* hashedRelayRetirement() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", slug, slug);
      const thread = `thread:delegated-task:command%3Amcp%3A${hex}`;

      const record = yield* enrolThread(thread, where.cwd).pipe(withHome(home));

      yield* markThreadGone(thread, record.row).pipe(withHome(home));

      const files = yield* fs.readDirectory(`${seats(home)}/retired/relay`);

      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^~[0-9a-f]{64}\.json$/u);
      expect(yield* standingOf(record.name).pipe(withHome(home))).toEqual(
        Standings.Gone({ record, thread })
      );
      expect(yield* deriveRecord(thread, home).pipe(withHome(home))).toEqual({
        enrolled: false,
        record,
        thread,
      });
      expect(
        Result.isFailure(
          yield* enrolThread(thread, home).pipe(withHome(home), Effect.result)
        )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "only an exact live projection restores the relay-retired seat and its original key",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.gen(function* restore() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const where = yield* project("git", slug, slug);

      const state = yield* fs.makeTempDirectoryScoped();

      const thread = `mcp:${hex}${tail}`;

      const base = `${home}/.t3/userdata`;

      const wiring = harness(state, unreachable);

      const mint = enrolAndMint(thread, where.cwd).pipe(
        Effect.provide(wiring),
        withHome(home)
      );

      const before = yield* mint;

      yield* markThreadGone(thread, before.record.row).pipe(withHome(home));
      yield* fs.makeDirectory(base, { recursive: true });

      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(`${base}/statev2.sqlite`)),
        (handle) =>
          Effect.sync(() => {
            handle.close();
          })
      );

      yield* Effect.sync(() => {
        db.exec(`CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, created_at TEXT, updated_at TEXT
    ); CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, completed_at TEXT
    );`);
      });

      expect(Result.isFailure(yield* mint.pipe(Effect.result))).toBe(true);

      yield* Effect.sync(() =>
        db
          .prepare(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'then', NULL, 'then', 'then')"
          )
          .run(thread)
      );
      expect(Result.isFailure(yield* mint.pipe(Effect.result))).toBe(true);

      yield* Effect.sync(() =>
        db
          .prepare(
            "UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ?"
          )
          .run(thread)
      );

      const after = yield* mint;

      expect(after).toEqual(before);
      expect(
        yield* standingOf(before.record.name).pipe(withHome(home))
      ).toEqual(Standings.Active({ record: before.record, thread }));

      yield* fs.rename(
        `${seats(home)}/${thread}.json`,
        `${seats(home)}/retired/${thread}.json`
      );
      expect(Result.isFailure(yield* mint.pipe(Effect.result))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.live.prop(
  "an enrolled thread whose key is held mints without waiting on its enrol lock",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, base]) =>
    Effect.gen(function* heldKey() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);
      const thread = `mcp:${hex}${tail}`;
      const row = `t3-${hex.toLowerCase()}`;
      const secrets = new Map<string, string>();
      const state = yield* fs.makeTempDirectoryScoped();

      const mint = enrolAndMint(thread, where.cwd).pipe(
        Effect.provide(
          Layer.merge(
            harness(state, unreachable, [], { secrets }),
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { HOME: home } })
            )
          )
        )
      );

      yield* mint;
      yield* fs.makeDirectory(`${seats(home)}/.locks/enrol-${row}.lock`, {
        mode: 0o700,
        recursive: true,
      });

      const minted = yield* mint.pipe(Effect.timeout("3 seconds"));

      expect(minted.record.name).toBe(`${base}/${row}`);
      expect([...secrets.keys()]).toEqual([secretName(minted.record.name)]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "two threads minting at once against a slow key store do not wait on each other's enrol lock",
  [Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([tail, base]) =>
    Effect.gen(function* parallelThreads() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const where = yield* project("git", base, base);
      const secrets = new Map<string, string>();

      const bothAdding = yield* Deferred.make<null>();
      const adding = new Set<string>();

      const store = SecretStore.of({
        add: (key, value) =>
          Effect.gen(function* overlap() {
            adding.add(key);

            if (adding.size === 2) {
              yield* Deferred.succeed(bothAdding, null);
            }

            yield* Deferred.await(bothAdding);
          }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                secrets.set(key, Redacted.value(value));
              })
            )
          ),
        exists: (key) => Effect.sync(() => secrets.has(key)),
        lease: (key) =>
          Effect.sync(() => Redacted.make(secrets.get(key) ?? "")),
      });

      const mint = (hex: string) =>
        Effect.gen(function* mintThread() {
          const state = yield* fs.makeTempDirectoryScoped();

          return yield* enrolAndMint(`mcp:${hex}${tail}`, where.cwd).pipe(
            Effect.provide(
              Layer.merge(
                harness(state, unreachable, [], { secretStore: store }),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { HOME: home } })
                )
              )
            )
          );
        });

      const minted = yield* Effect.all([mint("aaaaaaaa"), mint("bbbbbbbb")], {
        concurrency: "unbounded",
      });

      expect(adding.size).toBe(2);
      expect(minted.map((each) => each.record.row)).toEqual([
        "t3-aaaaaaaa",
        "t3-bbbbbbbb",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
