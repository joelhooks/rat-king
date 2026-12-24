import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { didFor, secretName } from "@rat-king/ratking-client/name";
import { Inbox, NotDelivered } from "@rat-king/ratking-client/ratking";
import type { T3ProbeReader } from "@rat-king/ratking-client/ratking";
import { readProbeProjection } from "@rat-king/ratking-client/t3-projection";
import {
  Clock,
  Deferred,
  Effect,
  FileSystem,
  Path,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { openJournal } from "../src/t3-journal.ts";
import {
  checkProbe,
  ProbeSeat,
  probeSocket,
  requestProbe,
} from "../src/t3-probe.ts";
import { probeAdmission } from "../src/t3-relay.ts";
import { fakeMailbox, mail, peopleFor } from "./fixture.ts";

const seat = Schema.decodeUnknownSync(ProbeSeat)({
  name: "example/t3-aaaaaaaa",
  thread: "aaaaaaaa-fake-test-thread",
});

const date = "2000-01-01T00:00:00.000Z";

const init = (file: string) =>
  Effect.sync(() => {
    const db = new DatabaseSync(file);

    try {
      db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, completed_at TEXT, status TEXT);
      CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT);`);

      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL)"
      ).run(seat.thread, date, date, date);
    } finally {
      db.close();
    }
  });

it.live(
  "proves the current lease, opens a signed specimen across the socket, and leaves waiting mail untouched",
  () =>
    Effect.gen(function* probePath() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const dir = yield* fs.makeTempDirectoryScoped();

      const file = path.join(dir, "projection.sqlite");

      const socket = path.join(dir, "probe.sock");

      const who = yield* peopleFor(
        didFor("did:web:{agent}.agents.example.invalid", {}, seat.name)
      );

      const waiting = yield* mail(who, 1, "accepted", {
        body: "real mail stays held",
        cc: [],
        kind: "message",
        thread: "waiting",
        to: seat.name,
      });

      const peerBody = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json)
      )(JSON.stringify({ document: who.testerDocument }));

      const mailbox = fakeMailbox([waiting], undefined, undefined, {
        peers: () => Effect.succeed({ body: peerBody, status: 200 }),
      });

      const wiring = harness(dir, mailbox.http, [], {
        secrets: new Map([[secretName(seat.name), JSON.stringify(who.tester)]]),
      });

      yield* init(file);

      const before = yield* fs.readFile(file);

      const receipts = yield* openJournal(dir);

      yield* receipts.init;

      yield* Effect.gen(function* withReader() {
        const inbox = yield* Inbox;

        const active = yield* Deferred.make<T3ProbeReader>();

        yield* inbox.attach(seat.name);

        yield* Effect.forkScoped(
          inbox.t3ProbeReader("test-probe", (reader) =>
            Deferred.succeed(active, reader).pipe(Effect.asVoid)
          )
        );

        const reader = yield* Deferred.await(active).pipe(
          Effect.timeout("5 seconds")
        );

        yield* probeSocket(socket, (requested) =>
          checkProbe(
            requested,
            reader,
            readProbeProjection(file, requested.thread),
            probeAdmission(seat.name, Effect.succeed({}), receipts)
          )
        );

        const result = yield* requestProbe(socket, seat);

        expect(result).toMatchObject({
          ...seat,
          ok: true,
          stages: {
            admission: { postable: true, status: "pass", verified: true },
            lease: { generation: 1, status: "pass" },
            projection: { archived: true, status: "pass" },
          },
          version: 1,
        });

        expect(
          mailbox.calls.filter(({ nsid }) =>
            /\.(?:list|listPage|deliver|ack|send)$/u.test(nsid)
          )
        ).toEqual([]);

        expect(mailbox.sends).toEqual([]);

        expect(waiting.state).toBe("accepted");

        expect(
          yield* receipts.state(seat.name, yield* Clock.currentTimeMillis)
        ).toEqual({ deadline: 0, recent: 0, uncertain: false });
      }).pipe(Effect.provide(wiring), Effect.scoped);

      expect(yield* fs.readFile(file)).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const fault = new NotDelivered({
  code: "NotAttempted",
  reason: "fixture failure",
});

const fixtureReader: T3ProbeReader = {
  lease: Effect.succeed({
    expiresAt: "2099-01-01T00:00:00.000Z",
    generation: 1,
  }),
  specimen: Effect.succeed({ from: seat.name, verified: true }),
};

it.effect.each([
  [{ wakesPerHour: 9 }, true],
  [{ wakesPerHour: 3 }, false],
  [{ threads: { [seat.name]: { wakesPerHour: 9 } }, wakesPerHour: 3 }, true],
  [{ threads: { [seat.name]: { wakesPerHour: 3 } }, wakesPerHour: 9 }, false],
] as const)(
  "three recent wakes under %o admit the probe: %s",
  ([config, admitted]) =>
    Effect.gen(function* cappedProbe() {
      const result = yield* probeAdmission(seat.name, Effect.succeed(config), {
        state: () =>
          Effect.succeed({ deadline: 0, recent: 3, uncertain: false }),
      })({ from: "peer", verified: true }, 0).pipe(Effect.result);

      expect(Result.isSuccess(result)).toBe(admitted);
    })
);

it.effect.prop(
  "reports the first failed stage and skips later, unreachable work",
  [
    Schema.Literals([
      "lease",
      "projection",
      "schema",
      "deleted",
      "active",
      "pending",
      "open",
      "policy",
    ]),
  ],
  ([failure]) =>
    Effect.gen(function* failures() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const dir = yield* fs.makeTempDirectoryScoped();

      const file = path.join(dir, "projection.sqlite");

      if (failure !== "schema") {
        yield* init(file);
      }

      yield* Effect.sync(() => {
        const db = new DatabaseSync(file);

        try {
          if (failure === "deleted") {
            db.prepare(
              "UPDATE orchestration_v2_projection_threads SET deleted_at = ?"
            ).run(date);
          } else if (failure === "active") {
            db.prepare(
              "INSERT INTO orchestration_v2_projection_runs VALUES ('run', ?, 1, NULL, 'running')"
            ).run(seat.thread);
          } else if (failure === "pending") {
            db.prepare(
              "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending')"
            ).run(seat.thread);
          }
        } finally {
          db.close();
        }
      });

      const projected =
        failure === "projection" ||
        failure === "lease" ||
        failure === "schema" ||
        failure === "deleted";

      const specimen =
        failure === "open" ? Effect.fail(fault) : fixtureReader.specimen;

      const result = yield* checkProbe(
        seat,
        {
          lease: failure === "lease" ? Effect.fail(fault) : fixtureReader.lease,
          specimen: projected
            ? Effect.die("specimen opened after an earlier failure")
            : specimen,
        },
        failure === "lease"
          ? Effect.die("projection read after a failed lease")
          : readProbeProjection(
              file,
              failure === "projection" ? "missing" : seat.thread
            ),
        probeAdmission(
          seat.name,
          Effect.succeed({
            threads:
              failure === "policy"
                ? { [seat.name]: { block: [seat.name] } }
                : {},
          }),
          {
            state: () =>
              Effect.succeed({ deadline: 0, recent: 0, uncertain: false }),
          }
        )
      );

      expect(result.ok).toBe(false);
      expect(result.stages.lease.status).toBe(
        failure === "lease" ? "fail" : "pass"
      );
      const projectionStatus = projected ? "fail" : "pass";

      expect(result.stages.projection.status).toBe(
        failure === "lease" ? "skipped" : projectionStatus
      );
      expect(result.stages.admission.status).toBe(
        projected ? "skipped" : "fail"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
