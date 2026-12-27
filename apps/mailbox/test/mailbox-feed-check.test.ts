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
  askRetired,
  checkMailboxFeed,
  lastMailboxFeed,
} from "../../../stacks/nest/alarm-letter-collector.ts";
import {
  feedLines,
  feedReadings,
} from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  ASKED_AGAIN,
  FeedNotes,
  OVERTAKEN_MS,
} from "../../../stacks/nest/alarm-letters.ts";
import { collectDigestWaitingMail } from "../../../stacks/nest/digest-mail-collector.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import {
  appendTraffic,
  listTraffic,
  trafficDid,
  TrafficOutboxEntry,
} from "../src/traffic-store.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";
import { testStoreFor } from "./helpers.ts";

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

const PRIVATE = "private-letter-text";

const count = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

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
          const { events } = listTraffic(storage.sql, {
            cursor: url.searchParams.get("cursor") ?? "0",
            limit: Number(url.searchParams.get("limit")),
          });

          reply(
            200,
            JSON.stringify({
              events:
                failing && broken === "event"
                  ? [{ ...events[0], time: PRIVATE }]
                  : events,
            })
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
