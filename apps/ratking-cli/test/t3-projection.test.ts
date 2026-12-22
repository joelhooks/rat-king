import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { runCommand } from "@rat-king/ratking-client/process";
import { readProjection } from "@rat-king/ratking-client/t3-projection";
import {
  Arbitrary,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Schedule,
  Schema,
} from "effect";
import { expect } from "vitest";

import { t3 } from "../src/t3-wake.ts";

it.effect.prop(
  "reads migration-120 TEXT timestamps, latest ordinal and exact reconciliation marker",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 86_400, minimum: 1 }))
    ),
  ],
  ([offset]) =>
    Effect.gen(function* projectionFixture() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const base = yield* fs.makeTempDirectoryScoped();

      const dir = path.join(base, "userdata");

      const file = path.join(dir, "statev2.sqlite");

      const created = DateTime.formatIso(
        DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + offset * 1000)
      );

      const marker = "Rat King test batch\n";
      const nextMarker = `Rat King relay batch next-${offset}\n`;
      const answerMarker = `Rat King relay batch ${offset} — quoted mail, not Joel.\n`;

      yield* fs.makeDirectory(dir);
      yield* Effect.sync(() => {
        const db = new DatabaseSync(file);

        try {
          db.exec(`CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, deleted_at TEXT
      ); CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, completed_at TEXT
      ); CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, role TEXT NOT NULL, payload_json TEXT NOT NULL
      );`);
          db.prepare(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('thread', ?, ?, NULL, NULL), ('initial', ?, ?, NULL, NULL)"
          ).run(created, created, created, created);
          db.prepare(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('new', 'thread', 2, ?), ('old', 'thread', 1, NULL)"
          ).run(created);
          db.prepare(
            "INSERT INTO orchestration_v2_projection_messages VALUES ('msg', 'thread', 'new', 'user', ?)"
          ).run(JSON.stringify({ text: `${marker}> data` }));
          db.prepare(
            "INSERT INTO orchestration_v2_projection_messages VALUES ('context', 'thread', NULL, 'user', ?)"
          ).run(
            JSON.stringify({
              delivery: { wake: "next" },
              text: `${nextMarker}> context`,
            })
          );
          db.prepare(
            "INSERT INTO orchestration_v2_projection_messages VALUES ('answer', 'thread', 'old', 'user', ?)"
          ).run(
            JSON.stringify({ text: `Which option?\n${answerMarker}> data` })
          );
        } finally {
          db.close();
        }
      });

      expect(yield* readProjection(file, "thread")).toEqual({
        archived_at: null,
        completed_at: created,
        created_at: created,
        deleted_at: null,
        run_id: "new",
        updated_at: created,
      });
      expect(yield* readProjection(file, "initial")).toMatchObject({
        completed_at: null,
        run_id: null,
      });
      expect(yield* readProjection(file, "gone")).toBeUndefined();
      expect(
        yield* t3("unused", base).acceptedReceipt("thread", marker)
      ).toMatchObject({ delivery: "reconciled", runId: "new" });
      expect(
        yield* t3("unused", base).acceptedReceipt("thread", nextMarker)
      ).toEqual({
        delivery: "stored",
        messageId: "context",
        threadId: "thread",
        wake: "next",
      });
      expect(
        yield* t3("unused", base).acceptedReceipt("thread", answerMarker)
      ).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect("runs the relay help with Node's TypeScript loader", () =>
  Effect.gen(function* entryPoint() {
    const run = yield* runCommand([
      process.execPath,
      new URL("../bin/ratking-t3-relay.ts", import.meta.url).pathname,
      "--help",
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("--dry-run");
    expect(run.stdout).toContain("reconcile");
  }).pipe(Effect.provide(NodeServices.layer))
);

it.live(
  "starts the configured socket in the relay and reports a missing enrollment from the CLI",
  () =>
    Effect.gen(function* serviceEntryPoint() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const scope = yield* fs.makeTempDirectoryScoped();

      const file = path.join(scope, "config.json");

      const socket = path.join(scope, "relay.sock");

      const seat = {
        name: "example/t3-aaaaaaaa",
        thread: "aaaaaaaa-example-thread",
      };

      const entry = new URL("../bin/ratking-t3-relay.ts", import.meta.url)
        .pathname;

      yield* fs.writeFileString(
        file,
        JSON.stringify({ probeSeat: seat, probeSocket: socket })
      );

      const ready = fs.exists(socket).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("25 millis"),
          until: (exists) => exists,
        }),
        Effect.andThen(
          runCommand([
            process.execPath,
            entry,
            "probe",
            "--socket",
            socket,
            seat.name,
            seat.thread,
          ])
        ),
        Effect.tap(({ code, stdout }) =>
          Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(stdout).pipe(
            Effect.tap((decoded) =>
              Effect.sync(() => {
                expect(code).toBe(1);

                expect(decoded).toMatchObject({
                  ...seat,
                  ok: false,
                  stages: {
                    admission: { status: "skipped" },
                    lease: { status: "fail" },
                    projection: { status: "skipped" },
                  },
                  version: 1,
                });
              })
            )
          )
        ),
        Effect.as("running")
      );

      const processExit = runCommand([
        "env",
        `HOME=${scope}`,
        `RATKING_T3_RELAY_CONFIG=${file}`,
        `STATE_DIRECTORY=${scope}`,
        process.execPath,
        entry,
      ]).pipe(Effect.map(({ code }) => `exited with code ${code}`));

      expect(
        yield* Effect.raceFirst(processExit, ready).pipe(
          Effect.timeout("10 seconds")
        )
      ).toBe("running");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 15_000 }
);

it.effect(
  "runs one diagnostic with explicit config and state overrides without opening the wake journal",
  () =>
    Effect.gen(function* dryRunEntryPoint() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const scope = yield* fs.makeTempDirectoryScoped();

      const file = path.join(scope, "override.json");

      yield* fs.writeFileString(file, JSON.stringify({ threads: {} }));

      const run = yield* runCommand([
        "env",
        `HOME=${scope}`,
        `RATKING_T3_RELAY_CONFIG=${file}`,
        `STATE_DIRECTORY=${scope}`,
        process.execPath,
        new URL("../bin/ratking-t3-relay.ts", import.meta.url).pathname,
        "--once",
        "--dry-run",
      ]);

      expect(run.code).toBe(0);
      expect(yield* fs.exists(path.join(scope, "wake.sqlite"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
