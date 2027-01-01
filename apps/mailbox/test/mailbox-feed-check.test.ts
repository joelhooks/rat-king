import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import * as Health from "@rat-king/lexicon/mailbox.nameHealth";
import * as Waiting from "@rat-king/lexicon/mailbox.waitingState";
import {
  Clock,
  Console,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  healthy,
  recorder,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { startNotes } from "../../../stacks/nest/alarm-feed.ts";
import {
  acknowledgeGap,
  askRetired,
  checkMailboxFeed,
  lastMailboxFeed,
  resumeGap,
  trafficOutbox,
} from "../../../stacks/nest/alarm-letter-collector.ts";
import {
  feedFact,
  feedLines,
  feedReadings,
} from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  ASKED_AGAIN,
  FeedNotes,
  OVERTAKEN_MS,
} from "../../../stacks/nest/alarm-letters.ts";
import { prepareAlarmDeliveries } from "../../../stacks/nest/alarm-mail.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmPorts } from "../../../stacks/nest/alarm.ts";
import { collectDigestWaitingMail } from "../../../stacks/nest/digest-mail-collector.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import {
  appendTraffic,
  trafficPage,
  trafficDid,
  TrafficOutboxEntry,
} from "../src/traffic-store.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";
import { testStoreFor } from "./helpers.ts";

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

it.effect.prop(
  "Traffic warning retries keep the encrypted envelope out of the shared journal, even across a lost reply and a damaged outbox",
  { base: StageConfig, ship: ShipSettings, unknown: Schema.Boolean },
  ({ base, ship, unknown }) =>
    Effect.gen(function* retry() {
      const fs = yield* FileSystem.FileSystem;

      const { config, state, systemd } = yield* alarmStage(
        base,
        ship,
        "http://fixture.invalid",
        ["desk-0"]
      );

      const settings = {
        ...config.alarm,
        mailboxFeed: true as const,
        owners: { readers: config.alarm.musterDesk },
      };

      const stage = { ...config, alarm: settings };

      const gap = {
        after: 3,
        at: NOW,
        discardedThrough: 10,
        high: 10,
        id: `${NOW}-1`,
        reason: unknown ? ("unknown" as const) : ("expired" as const),
      };

      const facts = {
        ...healthy,
        mailboxFeed: feedFact({ ...startNotes([]), gaps: [gap] }, new Map()),
      };

      const attempts: string[] = [];
      let prepares = 0;
      let failures = 0;

      const ports: AlarmPorts<FileSystem.FileSystem> = {
        ...recorder().ports,
        prepare: (key, names, text, over) => {
          if (key !== "readers.traffic-gap") {
            return Effect.succeed([]);
          }

          prepares += 1;

          return prepares === 1
            ? Effect.fail(new FleetError({ reason: "Not ready" }))
            : prepareAlarmDeliveries(stage, key, names, text, over).pipe(
                Effect.scoped,
                Effect.provide([
                  FetchHttpClient.layer,
                  secretStoreLayer({}),
                  NodeServices.layer,
                ]),
                Effect.provide(systemd),
                Effect.mapError(
                  () => new FleetError({ reason: "Preparation failed" })
                )
              );
        },
        save: (journal) =>
          Effect.sync(() => {
            expect(JSON.stringify(journal)).not.toContain(
              "readers.traffic-gap"
            );
            expect(JSON.stringify(journal)).not.toContain(gap.id);
          }),
        send: (delivery) =>
          Effect.gen(function* send() {
            const disk = yield* trafficOutbox(stage).load;
            expect(disk.pending).toContainEqual(delivery);
            attempts.push(JSON.stringify(delivery.envelope));

            return yield* attempts.length === 1
              ? Effect.fail(new FleetError({ reason: "Lost reply" }))
              : Effect.void;
          }),
        traffic: trafficOutbox(stage),
        unavailable: Effect.sync(() => {
          failures += 1;
        }),
      };

      let shared = emptyJournal;

      for (const step of [0, 1, 2, 3]) {
        shared = yield* alarmCycle(shared, facts, NOW + step, settings, ports);

        if (step === 0) {
          const queued = yield* trafficOutbox(stage).load;
          expect(queued.trafficNotices).toEqual([gap.id]);
          expect(queued.notices.map((notice) => notice.key)).toEqual([
            "readers.traffic-gap",
          ]);
        }
      }

      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      expect(prepares).toBe(2);
      expect(failures).toBe(2);
      const path = `${state}/traffic-warnings.json`;
      yield* fs.writeFileString(path, "broken");

      const next = yield* alarmCycle(
        shared,
        { ...facts, slots: { free: 1, max: 100 } },
        NOW + 4,
        settings,
        ports
      );

      expect(next.alarms["filer.slots"]?.value).toBe("firing");
      expect(failures).toBe(3);
      expect(yield* fs.readFileString(path)).toBe("broken");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 30_000 }
);

const PRIVATE = "private-letter-text";

const count = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

it.effect.prop(
  "A stopped feed survives reload, the restart is a second write, and only the exact local acknowledgement hides stale evidence",
  {
    base: StageConfig,
    floor: count(1, 1_000_000),
    ship: ShipSettings,
  },
  ({ base, ship, floor }) =>
    Effect.gen(function* durable() {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      let discarded = floor;
      let legacyOnly = false;
      let refuseStart = false;

      const step = {
        at: NOW,
        id: "3mxcx45mn7se2",
        number: floor,
        recipient: "did:web:box.invalid",
        sender: "did:web:desk.invalid",
        seq: floor,
        state: "acked",
      };

      const events = Array.from({ length: 100 }, (_, i) => ({
        ciphertextSize: 10,
        messageId: step.id,
        recipientDid: step.recipient,
        recipientSeq: floor + i,
        senderDid: step.sender,
        seq: floor + i,
        state: step.state,
        time: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
      }));

      const savedSteps: string[] = [];

      const origin = yield* localServer((request, response) => {
        const cursor = new URL(
          request.url ?? "/",
          "http://fixture.invalid"
        ).searchParams.get("cursor");

        if (refuseStart && cursor === null) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "InvalidCursor" }));

          return;
        }

        if (legacyOnly) {
          response.writeHead(200, { "content-type": "application/json" });

          const limit = Number(
            new URL(
              request.url ?? "/",
              "http://fixture.invalid"
            ).searchParams.get("limit")
          );

          const page = events
            .filter((row) => row.seq > Number(cursor))
            .slice(0, limit);

          response.end(
            JSON.stringify({
              cursor: String(page.at(-1)?.seq ?? 0),
              events: page,
            })
          );
          savedSteps.push(cursor ?? "probe");

          return;
        }

        const window = {
          discardedThrough: discarded,
          generation: "legacy",
          high: discarded,
        };

        if (cursor === String(discarded)) {
          savedSteps.push("first page");
        }

        const expired = cursor !== null && Number(cursor) < discarded;
        response.writeHead(expired ? 410 : 200, {
          "content-type": "application/json",
        });
        response.end(
          JSON.stringify(
            expired
              ? { error: "TrafficGap", reason: "expired", window }
              : { cursor: String(discarded), events: [], window }
          )
        );
      });

      const { config, state, systemd } = yield* alarmStage(
        base,
        ship,
        origin,
        []
      );

      const stage = {
        ...config,
        alarm: {
          ...config.alarm,
          mailboxFeed: true as const,
          owners: { readers: config.alarm.musterDesk },
        },
      };

      const file = `${state}/traffic-gaps.json`;
      const legacy = `${state}/mailbox-feed.json`;

      const check = checkMailboxFeed(stage).pipe(
        Effect.updateService(FileSystem.FileSystem, (real) => ({
          ...real,
          open: (path, options) =>
            real.open(path, options).pipe(
              Effect.map(
                (handle) =>
                  new Proxy(handle, {
                    get(target, key: keyof typeof handle) {
                      if (key === "sync") {
                        return target.sync.pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              savedSteps.push(
                                path === state ? "directory" : "file"
                              );
                            })
                          )
                        );
                      }

                      return target[key];
                    },
                  })
              )
            ),
          rename: (from, to) =>
            real.rename(from, to).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (to === file) {
                    savedSteps.push("rename");
                  }
                })
              )
            ),
        })),
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
        Effect.provide(systemd)
      );

      const read = fs
        .readFileString(file)
        .pipe(
          Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(FeedNotes)))
        );

      yield* fs.writeFileString(legacy, JSON.stringify(startNotes([])), {
        mode: 0o600,
      });
      expect((yield* check).mailboxFeed).not.toBeNull();
      expect(savedSteps).toEqual(["file", "rename", "directory"]);
      const stopped = yield* read;
      expect(stopped.version).toBe(2);
      expect(stopped.floor).toBeUndefined();
      expect(stopped.gaps?.[0]?.restart).toBeUndefined();
      expect(stopped.gaps?.[0]).toMatchObject({
        after: 0,
        discardedThrough: floor,
        reason: "expired",
      });
      yield* resumeGap(stage, [`${NOW}-1`]).pipe(Effect.flip);
      savedSteps.length = 0;
      yield* check;
      expect(savedSteps).toEqual([
        "file",
        "rename",
        "directory",
        "first page",
        "file",
        "rename",
        "directory",
      ]);
      expect((yield* read).gaps?.[0]?.restart).toEqual({
        after: floor,
        at: NOW,
        high: floor,
      });
      discarded += 1;
      yield* check;
      const saved = yield* fs.readFileString(file);
      yield* TestClock.adjust("16 minutes");

      const digest = lastMailboxFeed(stage).pipe(
        Effect.map(({ mailboxFeed }) =>
          feedLines(mailboxFeed ?? null, NOW).join(" ")
        )
      );

      expect(yield* digest).toContain(`didn't see steps 1 to ${floor}.`);
      yield* acknowledgeGap(stage, [`${NOW}-3`]).pipe(Effect.flip);
      expect(yield* digest).toContain(`${NOW}-1`);
      yield* acknowledgeGap(stage, [`${NOW}-1`]);
      expect(yield* digest).not.toContain(`${NOW}-1`);
      expect(yield* digest).toContain(`${NOW}-2`);
      expect(yield* fs.readFileString(file)).toBe(saved);
      const until = NOW + 3_600_000;

      const paused = {
        ...stopped,
        gaps: stopped.gaps?.map((gap) => ({ ...gap, waitUntil: until })),
      };

      yield* fs.writeFileString(file, JSON.stringify(paused));
      expect(yield* digest).toContain(
        `restart paused until ${DateTime.formatIso(DateTime.makeUnsafe(until))}`
      );
      expect(yield* digest).toContain("may not be checked");
      expect(yield* digest).not.toContain("catching up");
      yield* TestClock.setTime(until);
      expect(yield* digest).not.toContain("restart paused until");
      expect(yield* digest).toContain(
        "letter check has no result from the last 15 minutes"
      );
      yield* TestClock.setTime(NOW);
      expect(yield* digest).not.toContain("catching up");
      expect(yield* digest).toContain("restart paused until");

      const generation = {
        ...stopped,
        floor,
        gaps: stopped.gaps?.map((gap) => ({
          ...gap,
          after: floor,
          discardedThrough: floor + 100,
          high: floor + 100,
          reason: "generation",
        })),
      };

      yield* fs.writeFileString(
        file,
        JSON.stringify({ ...startNotes([]), checked: NOW })
      );
      expect(yield* digest).not.toContain("may not be checked");
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          ...generation,
          behind: false,
          checked: NOW,
          doubt: false,
        })
      );
      expect(yield* digest).toContain("may not be checked");
      yield* fs.writeFileString(file, JSON.stringify(generation));
      yield* check;
      expect((yield* read).gaps?.[0]?.restart).toBeUndefined();
      legacyOnly = true;
      yield* check;
      expect((yield* read).gaps?.[0]?.restart).toBeUndefined();
      yield* fs.writeFileString(
        file,
        JSON.stringify({ ...generation, recent: [step] })
      );
      const request = `${file}.resume-${NOW}-1`;
      yield* fs.writeFileString(
        request,
        JSON.stringify({ at: NOW, by: "operator", id: `${NOW}-2` })
      );
      yield* check;
      expect((yield* read).gaps?.[0]?.resume).toBeUndefined();
      expect((yield* read).gaps?.[0]?.restart).toBeUndefined();
      yield* fs.writeFileString(
        request,
        JSON.stringify({ at: NOW, by: "operator", id: `${NOW}-1` })
      );
      refuseStart = true;
      yield* check;
      expect(yield* digest).toContain(
        "server refused to read from the beginning"
      );
      expect((yield* read).gaps?.at(-1)?.restart).toBeUndefined();
      refuseStart = false;
      savedSteps.length = 0;
      yield* check;
      expect(savedSteps).toEqual([
        "probe",
        String(floor - 1),
        "file",
        "rename",
        "directory",
        String(floor - 1),
        "file",
        "rename",
        "directory",
      ]);
      expect((yield* read).floor).toBe(floor);
      expect(yield* digest).not.toContain("resumed from the saved position");
      expect(yield* digest).toContain("may not be checked");
      const catching = yield* read;
      yield* TestClock.adjust("16 minutes");
      expect(yield* digest).toContain(
        "letter check has no result from the last 15 minutes"
      );
      expect(yield* digest).not.toContain("resumed from the saved position");
      expect(yield* digest).not.toContain("still catching up");
      expect(yield* digest).toContain("may not be checked");
      yield* TestClock.setTime(NOW);
      savedSteps.length = 0;
      yield* check;
      expect(savedSteps).toEqual([
        String(floor + 79),
        "file",
        "rename",
        "directory",
      ]);
      const caught = yield* read;
      expect(yield* digest).not.toContain("resumed from the saved position");
      expect(yield* digest).not.toContain("may not be checked");

      for (const change of [
        { behind: true },
        { doubt: true },
        { floor: floor - 1, recent: [] },
      ]) {
        yield* fs.writeFileString(
          file,
          JSON.stringify({ ...caught, ...change })
        );
        expect(yield* digest).toContain("may not be checked");
        expect(yield* digest).not.toContain("resumed from the saved position");
      }

      const ordinary = {
        ...catching,
        gaps: catching.gaps?.map((g) => ({
          ...g,
          reason: "expired",
          restart: { after: floor, at: NOW, high: floor + 101 },
        })),
      };

      yield* fs.writeFileString(file, JSON.stringify(ordinary));
      expect(yield* digest).not.toContain("no longer reports a window");
      expect(yield* digest).toContain("may not be checked");
      expect(yield* fs.readFileString(legacy)).toBe(
        JSON.stringify(startNotes([]))
      );
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        FetchHttpClient.layer,
        secretStoreLayer({}),
      ])
    ),
  { arbitrary: { runs: 5 }, timeout: 30_000 }
);

const idOf = (index: number) =>
  `3mxcx45mn7se${"234567abcdefghijklmnopqrstuvwxyz"[index]}`;

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

it.effect.prop(
  "The check finds a passed-over letter through the real feed query, by name, and no letter text gets further than the answer",
  {
    answer: Schema.Literals([
      "waiting",
      "listed",
      "settled",
      "notHere",
      "refused",
    ]),
    base: StageConfig,
    before: count(0, 130),
    broken: Schema.Literals(["no", "event", "error", "state"]),
    letters: count(2, 8),
    retired: Schema.Array(Schema.Literals(["no", "silent", "yes"])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4)
    ),
    ship: ShipSettings,
    taken: count(1, 7),
  },
  ({ answer, base, before, broken, letters, retired, ship, taken }) =>
    Effect.gen(function* proof() {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const storage = yield* testStoreFor(trafficDid);
      const lines: string[] = [];
      const asked: string[] = [];
      let failing = false;
      let standing: "no" | "silent" | "yes" = "no";
      let sequence = 0;

      const append = (id: string, state: string, box = "desk-1") =>
        Effect.gen(function* appendEvent() {
          sequence += 1;

          appendTraffic(storage.sql, [
            yield* Schema.decodeUnknownEffect(TrafficOutboxEntry)({
              body: PRIVATE,
              ciphertextSize: 100,
              messageId: id,
              recipientDid: `did:web:${box}.invalid`,
              recipientSeq: sequence,
              senderDid: "did:web:desk-2.invalid",
              seq: sequence,
              state,
              time: iso(NOW),
            }),
          ]);
        });

      const origin = yield* localServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://fixture.invalid");

        const reply = (status: number, body: string) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(body);
        };

        if (url.pathname === Waiting.Method.path) {
          asked.push(url.search);

          reply(
            answer === "refused" ? 403 : 200,
            JSON.stringify({
              body: PRIVATE,
              state: answer === "refused" ? "settled" : answer,
            })
          );

          return;
        }

        if (url.pathname === Health.Method.path && standing !== "silent") {
          reply(
            200,
            JSON.stringify({
              complete: true,
              quietUnacked: 0,
              retired: standing === "yes",
            })
          );

          return;
        }

        if (url.pathname !== Traffic.Method.path) {
          reply(403, JSON.stringify({ error: "Forbidden", message: PRIVATE }));

          return;
        }

        if (failing && broken === "error") {
          reply(
            500,
            JSON.stringify({ error: "InternalError", message: PRIVATE })
          );

          return;
        }

        try {
          const cursor = url.searchParams.get("cursor");

          const result = trafficPage(
            storage.sql,
            {
              ...(cursor === null ? undefined : { cursor }),
              limit: Number(url.searchParams.get("limit")),
              window: url.searchParams.get("window") === "true",
            },
            false
          );

          reply(
            result.status,
            failing && broken === "event"
              ? result.body.replace(/"time":"[^"]+"/u, `"time":"${PRIVATE}"`)
              : result.body
          );
        } catch {
          reply(400, JSON.stringify({ error: "InvalidCursor" }));
        }
      });

      const { config, state, systemd } = yield* alarmStage(base, ship, origin, [
        "desk-0",
        "desk-1",
        "desk-2",
      ]);

      const stage = {
        ...config,
        alarm: { ...config.alarm, mailboxFeed: true as const },
      };

      const check = checkMailboxFeed(stage).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
        Effect.provide(systemd),
        Effect.provideService(Console.Console, {
          ...console,
          error: (line: string) => {
            lines.push(line);
          },
          log: (line: string) => {
            lines.push(line);
          },
        })
      );

      expect(yield* checkMailboxFeed(config)).toEqual({});
      expect((yield* lastMailboxFeed(stage)).mailboxFeed).toBeNull();

      yield* append(idOf(30), "accepted", "desk-0");
      yield* append(idOf(31), "accepted", "desk-0");
      yield* append(idOf(31), "delivered", "desk-0");

      for (let index = 0; index <= before; index += 1) {
        yield* append(idOf(index % 32), "queued", `other-${index}`);
      }

      expect((yield* check).mailboxFeed).toMatchObject({
        behind: false,
        letters: [],
      });

      for (let index = 0; index < letters; index += 1) {
        yield* append(idOf(index), "accepted");
      }

      const last = Math.min(taken, letters - 1);
      yield* append(idOf(last), "delivered");

      if (broken === "state") {
        yield* append(idOf(0), "expired");
      }

      expect((yield* check).mailboxFeed).toMatchObject({ letters: [] });
      yield* TestClock.adjust(OVERTAKEN_MS);
      yield* check;

      const { mailboxFeed } = yield* check;

      const verdict = {
        listed: null,
        notHere: "missing",
        refused: "unchecked",
        settled: null,
        waiting: "skipped",
      }[answer];

      const passed = Array.from({ length: last }, (_, index) =>
        idOf(index)
      ).slice(broken === "state" ? 1 : 0);

      expect(mailboxFeed?.letters.map(({ id }) => id).toSorted()).toEqual(
        verdict === null ? [] : passed
      );

      const again =
        answer === "settled" ? 0 : Math.min(passed.length, ASKED_AGAIN);

      expect(asked).toHaveLength(passed.length + again);
      expect([...new Set(asked)].toSorted()).toEqual(
        passed.map(
          (id) =>
            `?messageId=${id}&recipientDid=${encodeURIComponent("did:web:desk-1.invalid")}&senderDid=${encodeURIComponent("did:web:desk-2.invalid")}`
        )
      );

      for (const letter of mailboxFeed?.letters ?? []) {
        expect(letter).toMatchObject({
          mailbox: "unsure",
          recipient: "desk-1",
          sender: "desk-2",
          verdict,
        });
      }

      expect((yield* lastMailboxFeed(stage)).mailboxFeed).toEqual(mailboxFeed);

      expect(
        yield* collectDigestWaitingMail(stage).pipe(Effect.provide(systemd))
      ).toEqual(feedLines(mailboxFeed ?? null, NOW + OVERTAKEN_MS));

      const open = mailboxFeed?.letters.length ?? 0;

      for (const [index, said] of retired.entries()) {
        standing = said;
        const { mailboxFeed: next } = yield* check;

        const known = retired
          .slice(0, index + 1)
          .findLast((word) => word !== "silent");

        expect(next?.letters.map((letter) => letter.retired === true)).toEqual(
          Array.from({ length: open }).fill(known === "yes")
        );
      }

      const file = `${state}/mailbox-feed.json`;
      const saved = yield* fs.readFileString(file);
      expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o600);
      failing = true;

      if (broken === "event" || broken === "error") {
        expect(yield* check).toEqual({ mailboxFeed: null });
        expect(yield* fs.readFileString(file)).toBe(saved);
        expect(lines).toHaveLength(1);
      } else {
        expect(lines).toEqual([]);
      }

      const everything = [
        saved,
        ...lines,
        JSON.stringify(mailboxFeed),
        JSON.stringify(feedReadings(mailboxFeed, NOW)),
      ].join("\n");

      expect(everything).not.toContain(PRIVATE);
      yield* TestClock.adjust("16 minutes");
      expect((yield* lastMailboxFeed(stage)).mailboxFeed).toBeNull();
      yield* fs.writeFileString(file, "{broken");
      expect(yield* check).toEqual({ mailboxFeed: null });
      expect(yield* fs.readFileString(file)).toBe("{broken");
      expect(Schema.is(FeedNotes)({})).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        FetchHttpClient.layer,
        secretStoreLayer({}),
      ])
    ),
  { arbitrary: { runs: 25 }, timeout: 60_000 }
);

it.effect.prop(
  "Every mailbox that answers in time counts, however many others are slow, and the question ends after five seconds",
  [Schema.Array(count(0, 9000)).check(Schema.isMaxLength(20))],
  ([delays]) =>
    Effect.gen(function* proof() {
      const started = yield* Clock.currentTimeMillis;
      const answered: string[] = [];

      const asking = yield* askRetired(
        delays.map((_, index) => `box-${index}`),
        (mailbox) =>
          Effect.sleep(delays[Number(mailbox.slice(4))] ?? 0).pipe(
            Effect.as({
              complete: true,
              lastAck: null,
              lease: null,
              oldestWake: null,
              quietUnacked: 0,
              retired: true,
              undelivered: 0,
            }),
            Effect.tap(() =>
              Effect.sync(() => {
                answered.push(mailbox);
              })
            )
          )
      ).pipe(Effect.forkChild);

      for (let tick = 0; tick < 51; tick += 1) {
        yield* TestClock.adjust(100);
      }

      expect(asking.pollUnsafe()).toBeDefined();
      expect([...(yield* Fiber.join(asking)).keys()]).toEqual(answered);
      expect((yield* Clock.currentTimeMillis) - started).toBe(5100);

      if (delays.every((delay) => delay < 1600)) {
        expect(answered).toHaveLength(delays.length);
      }
    })
);
