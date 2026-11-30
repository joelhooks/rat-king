import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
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

      const facts = (session: string, thread: string, parent?: string) =>
        collectFacts(session, undefined, false, entries, parent, "rpc").pipe(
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
        expect(yield* facts("other", `fork-${id}`, parent)).toMatchObject({
          env: Option.none(),
          nameless: true,
          reads: false,
        });
      }

      yield* fs.writeFileString(
        `${folder}/invalid.json`,
        '{"name":"bare-name"}',
        { mode: 0o600 }
      );
      expect((yield* facts("other", "invalid")).env).toEqual(Option.none());
      expect((yield* facts("other", `../t3-seats/mcp:${id}`)).env).toEqual(
        Option.none()
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 } }
);

const quietMailbox = HttpClient.make((request) =>
  Effect.sync(() =>
    HttpClientResponse.fromWeb(
      request,
      request.url.includes("mailbox.list")
        ? Response.json({ events: [], throughSeq: 0 })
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
        "rpc"
      ).pipe(Effect.provide(config));

      const name = Option.getOrThrow(facts.env);

      expect(facts.nameless).toBe(false);
      expect(name.endsWith(`/${row}`)).toBe(true);
      expect(facts.t3Thread?.thread).toBe(`mcp:${id}`);
      expect(yield* fs.exists(record)).toBe(false);

      const secrets = new Map<string, string>();

      yield* Effect.gen(function* reader() {
        const ratking = yield* RatKing;

        yield* ratking.run(facts, () => Effect.void);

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
