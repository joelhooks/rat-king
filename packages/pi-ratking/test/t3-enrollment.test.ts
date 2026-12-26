import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { secretName } from "@rat-king/ratking-client/name";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { collectFacts } from "../src/extension.ts";
import type { NameEntryValue } from "../src/name.ts";
import { harness } from "./harness.ts";

const Row = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,31}$/u));

it.effect.prop(
  "only the enrolled T3 thread gets the recorded name, even across independent Pi sessions; siblings and forks cannot inherit it",
  [
    Arbitrary.schema(Row),
    Arbitrary.schema(Schema.String.check(Schema.isUUID(4))),
  ],
  ([row, id]) =>
    Effect.gen(function* proof() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const folder = `${home}/.local/state/rats-nest/t3-seats`;
      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      const name = `test-project/${row}`;
      yield* fs.writeFileString(
        `${folder}/mcp:${id}.json`,
        JSON.stringify({
          enrolledAt: "2026-01-01T00:00:00.000Z",
          lane: "proof",
          name,
          project: "test-project",
          row,
        }),
        { mode: 0o600 }
      );

      const entries: readonly NameEntryValue[] = [
        { name, session: "original", source: "env" },
      ];

      const cwd = `${home}/test-project`;

      yield* fs.makeDirectory(`${cwd}/.git`, { recursive: true });

      const facts = (session: string, thread: string, parent?: string) =>
        collectFacts(
          session,
          undefined,
          false,
          entries,
          parent,
          "rpc",
          cwd
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  HOME: home,
                  RATKING_NAME: "other-parent",
                  RATKING_PRINT_NAME: "provider-base",
                  T3CODE_THREAD_ID: thread,
                },
              })
            )
          )
        );

      for (const session of ["original", "new-pi-process"]) {
        expect(yield* facts(session, `mcp:${id}`)).toMatchObject({
          env: Option.some(name),
          nameless: false,
          reads: true,
        });
      }

      for (const parent of [undefined, "original"]) {
        const fork = yield* facts("other", `fork-${id}`, parent);

        expect(Option.getOrUndefined(fork.env)).toMatch(
          /^test-project\/t3-[0-9a-f]{12}$/u
        );

        expect(fork.env).not.toEqual(Option.some(name));
      }

      yield* fs.writeFileString(
        `${folder}/invalid.json`,
        '{"name":"bare-name"}',
        { mode: 0o600 }
      );
      expect((yield* facts("other", "invalid")).env).not.toEqual(
        Option.some("bare-name")
      );

      expect((yield* facts("other", `../t3-seats/mcp:${id}`)).env).not.toEqual(
        Option.some(name)
      );

      expect(
        (yield* facts(
          "other",
          `thread:subagent:${id.slice(0, 8).repeat(2)}`,
          "original"
        )).env
      ).toEqual(Option.none());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 } }
);

const quietMailbox = HttpClient.make((request) =>
  Effect.sync(() =>
    HttpClientResponse.fromWeb(
      request,
      request.url.includes("mailbox.list")
        ? Response.json({ events: [], throughSeq: 1 })
        : Response.json({ error: "MailboxUnavailable" }, { status: 503 })
    )
  )
);

it.live.prop(
  "an unenrolled T3 Pi thread derives its own t3- name without writing, then its reader enrols and mints that name through the shared function and claims it",
  [Arbitrary.schema(Schema.String.check(Schema.isUUID(4)))],
  ([id]) =>
    Effect.gen(function* proof() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const row = `t3-${id.slice(0, 8).toLowerCase()}`;
      const record = `${home}/.local/state/rats-nest/t3-seats/mcp:${id}.json`;
      const repo = `${yield* fs.makeTempDirectoryScoped()}/pi-thread-repo`;

      yield* fs.makeDirectory(`${repo}/.git`, { recursive: true });
      yield* fs.makeDirectory(`${repo}/src`, { recursive: true });

      const config = ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { HOME: home, T3CODE_THREAD_ID: `mcp:${id}` },
        })
      );

      const facts = yield* collectFacts(
        "fresh",
        undefined,
        false,
        [],
        undefined,
        "rpc",
        `${repo}/src`
      ).pipe(Effect.provide(config));

      const name = Option.getOrThrow(facts.env);

      expect(facts.nameless).toBe(false);
      expect(name).toBe(`pi-thread-repo/${row}`);
      expect(facts.t3Thread?.cwd).toBe(`${repo}/src`);
      expect(facts.t3Thread?.thread).toBe(`mcp:${id}`);
      expect(yield* fs.exists(record)).toBe(false);

      const secrets = new Map<string, string>();

      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* reader() {
        const ratking = yield* RatKing;

        yield* ratking.run(
          { ...facts, showWaiting: () => Effect.succeed(true) },
          () => Effect.void
        );

        const claimed = yield* ratking.status.pipe(
          Effect.map((status) => status.reader),
          Effect.filterOrFail(
            (state) =>
              (ReaderState.$is("Acquiring")(state) ||
                ReaderState.$is("Live")(state) ||
                ReaderState.$is("Retrying")(state)) &&
              secrets.has(secretName(name))
          ),
          Effect.retry(
            Schedule.spaced("20 millis").pipe(
              Schedule.while(({ attempt }) => attempt < 250)
            )
          )
        );

        expect(JSON.stringify(claimed)).toContain(name);
        const label = name.replace("/", ".");
        yield* fs.exists(`${stateDir}/cursors/${label}.json`).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("10 millis"),
            until: (found) => found,
          }),
          Effect.timeout("5 seconds")
        );
        expect(yield* fs.exists(`${stateDir}/earlier/${label}.json`)).toBe(
          false
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            harness(stateDir, quietMailbox, [], {
              secrets,
            }),
            config
          )
        )
      );

      expect(yield* fs.exists(record)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.effect.prop(
  "tui, print and ordinary rpc still use their original environment override",
  [Arbitrary.schema(Schema.Literals(["tui", "print", "rpc"]))],
  ([mode]) =>
    Effect.gen(function* proof() {
      const env = {
        RATKING_NAME: "interactive-name",
        RATKING_PRINT_NAME: "provider-base",
      };

      if (mode !== "rpc") {
        Object.assign(env, { T3CODE_THREAD_ID: "ignored-id" });
      }

      const facts = yield* collectFacts(
        "original",
        undefined,
        mode === "tui",
        [],
        undefined,
        mode
      ).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
      );

      expect(facts.env).toEqual(
        Option.some(mode === "tui" ? "interactive-name" : "provider-base")
      );
    })
);

const sha12 = (text: string) =>
  text.replaceAll("-", "").slice(-12).toLowerCase();

const seatRecord = (row: string) =>
  `${JSON.stringify(
    {
      enrolledAt: "2026-11-25T21:07:00.123456+00:00",
      lane: "proof",
      name: `rats-nest/${row}`,
      project: "rats-nest",
      row,
    },
    null,
    2
  )}\n`;

const readerState = (pick: (state: ReaderState) => boolean) =>
  Effect.gen(function* observe() {
    const ratking = yield* RatKing;

    return yield* ratking.status.pipe(
      Effect.map((status) => status.reader),
      Effect.filterOrFail(pick),
      Effect.retry(
        Schedule.spaced("20 millis").pipe(
          Schedule.while(({ attempt }) => attempt < 250)
        )
      )
    );
  });

it.live.prop(
  "a council seat enrolled by t3-seat, in its exact record shape and modes, keeps its name through the reader; a successor seat keeps requireExisting and is never freshly minted",
  [
    Arbitrary.schema(Schema.String.check(Schema.isUUID(4))),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([id, successor]) =>
    Effect.gen(function* seat() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const folder = `${home}/.local/state/rats-nest/t3-seats`;
      const row = `t3-${sha12(id)}`;
      const name = `rats-nest/${row}`;

      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      yield* fs.chmod(folder, 0o700);
      yield* fs.writeFileString(`${folder}/.lock`, "", { mode: 0o600 });
      yield* fs.writeFileString(`${folder}/${id}.json`, seatRecord(row), {
        mode: 0o600,
      });
      yield* fs.chmod(`${folder}/${id}.json`, 0o600);

      const config = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { HOME: home, T3CODE_THREAD_ID: id } })
      );

      const facts = yield* collectFacts(
        "seat",
        undefined,
        false,
        [],
        undefined,
        "rpc"
      ).pipe(Effect.provide(config));

      expect(facts.env).toEqual(Option.some(name));

      const secrets = new Map<string, string>();

      const other = yield* document(
        yield* identity("did:web:elsewhere.agents.example.invalid")
      );

      yield* Effect.gen(function* reader() {
        const ratking = yield* RatKing;

        if (successor) {
          yield* Directory.use((directory) => directory.record(name, other));
        }

        yield* ratking.run(
          successor
            ? { ...facts, succeeds: "old-seat", successor: true }
            : facts,
          () => Effect.void
        );

        if (successor) {
          const state = yield* readerState(
            (current) =>
              ReaderState.$is("Retrying")(current) &&
              current.reason.includes("Successor identity is unavailable")
          );

          expect(JSON.stringify(state)).toContain(name);
          expect(secrets.size).toBe(0);

          return;
        }

        yield* readerState(
          (current) =>
            (ReaderState.$is("Acquiring")(current) ||
              ReaderState.$is("Live")(current) ||
              (ReaderState.$is("Retrying")(current) &&
                Option.contains(current.name, name))) &&
            secrets.has(secretName(name))
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            harness(yield* fs.makeTempDirectoryScoped(), quietMailbox, [], {
              secrets,
            }),
            config
          )
        )
      );

      expect(yield* fs.readFileString(`${folder}/${id}.json`)).toBe(
        seatRecord(row)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);
