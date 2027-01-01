import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import {
  checkFeed,
  readRestartPage,
  startNotes,
} from "../../../stacks/nest/alarm-feed.ts";
import type { FeedPort } from "../../../stacks/nest/alarm-feed.ts";
import {
  feedFact,
  feedLines,
} from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  FeedNotes,
  readEvents,
  overdueLetters,
} from "../../../stacks/nest/alarm-letters.ts";
import {
  AlarmJournal,
  alarmCycle,
  alarmRecipients,
  emptyJournal,
} from "../../../stacks/nest/alarm.ts";
import { healthy, recorder, settings } from "./maintenance-fixtures.ts";
import { epoch, integer } from "./nest-rule-generators.ts";

const event = (seq: number) => ({
  at: 0,
  id: "old",
  number: seq,
  recipient: "box",
  sender: "sender",
  seq,
  state: "accepted",
});

it.effect.prop(
  "When retention moves between pages, only unread loss is a gap. Generation and unknown gaps stop without accepting any cursor",
  {
    at: epoch,
    hole: integer(1, 4),
    overlap: Schema.Boolean,
    reason: Schema.Literals(["expired", "generation", "unknown"]),
  },
  ({ at, reason, overlap, hole }) =>
    Effect.gen(function* moving() {
      yield* TestClock.setTime(at);

      const first = Array.from({ length: 100 }, (_, i) =>
        event((i + 1) * hole)
      );

      const after = 100 * hole;
      const discardedThrough = overlap ? 90 * hole : after + 1;

      const bounds = {
        discardedThrough,
        high: after + 10,
        oldest: discardedThrough + 1,
      };

      let requests = 0;

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("evidence only"),
        page: (cursor) =>
          Effect.sync(() => {
            requests += 1;

            if (requests === 1) {
              expect(cursor).toBe(0);

              return {
                bounds: { discardedThrough: 0, high: after + 5, oldest: hole },
                events: first,
                kind: "page",
              } as const;
            }

            expect(cursor).toBe(81 * hole - 1);

            return { bounds, kind: "gap", reason } as const;
          }),
        retired: () => Effect.succeed(new Map()),
      };

      const paused = yield* checkFeed(port, startNotes([]));
      expect(requests).toBe(2);
      expect(paused.recent.at(-1)?.seq).toBe(after);

      if (reason === "expired" && overlap) {
        expect(paused.gaps).toBeUndefined();
        expect(paused.recent).toEqual(first.slice(90));
      } else {
        expect(paused.gaps?.[0]).toMatchObject({
          after,
          at,
          discardedThrough,
          reason,
        });
      }

      if (reason !== "expired") {
        expect((yield* checkFeed(port, paused)).gaps).toEqual(paused.gaps);
        expect(requests).toBe(2);
      }
    })
);

it.prop(
  "Replayed mail stays visible to the held-reader rule but neither it nor replayed deliveries create passed-over alerts",
  { at: epoch, high: integer(10, 500) },
  ({ at, high }) => {
    const now = at + 700_000;
    const accepted = (seq: number) => ({ ...event(seq), at, id: String(seq) });

    const gap = {
      after: 0,
      at,
      discardedThrough: 1,
      high,
      id: `${at}-1`,
      reason: "expired" as const,
      restart: { after: 1, at, high },
    };

    const initial = {
      ...startNotes([]),
      behind: false,
      checked: now,
      gaps: [gap],
      version: 2 as const,
    };

    const carried = readEvents(
      { ...startNotes([]), behind: false },
      [accepted(1)],
      at
    );

    const first = readEvents(
      { ...initial, letters: carried.letters },
      [
        accepted(high - 3),
        accepted(high - 2),
        { ...accepted(high - 2), seq: high - 1, state: "delivered" },
        accepted(high),
      ],
      now
    );

    expect(overdueLetters(first, now)).toEqual([]);
    expect(feedFact(first, new Map()).waiting?.box?.newest.id).toBe(
      String(high)
    );

    const fresh = readEvents(
      first,
      [
        accepted(high + 1),
        accepted(high + 2),
        { ...accepted(high + 2), seq: high + 3, state: "delivered" },
      ],
      now
    );

    expect(overdueLetters(fresh, now).map((l) => l.number)).toEqual([
      1,
      high + 1,
    ]);
  }
);

const reload = Schema.decodeEffect(Schema.fromJsonString(FeedNotes));

it.effect.prop(
  "A moving boundary before restart extends the same incident. Frequent restarts wait an hour, then resume without permission",
  { at: epoch, step: integer(2, 500) },
  ({ at, step }) =>
    Effect.gen(function* interruptions() {
      let discardedThrough = step;
      let requests = 0;

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("stopped"),
        page: (after) =>
          Effect.sync(() => {
            requests += 1;
            const bounds = { discardedThrough, high: discardedThrough };

            return after !== undefined && after < discardedThrough
              ? ({ bounds, kind: "gap", reason: "expired" } as const)
              : ({ bounds, events: [], kind: "page" } as const);
          }),
        retired: () => Effect.succeed(new Map()),
      };

      yield* TestClock.setTime(at);
      const first = yield* checkFeed(port, startNotes([]));
      discardedThrough += step;

      let current = yield* checkFeed(
        port,
        yield* reload(JSON.stringify(first))
      );

      expect(current.gaps).toHaveLength(1);
      expect(current.gaps?.[0]).toMatchObject({
        id: `${at}-1`,
        restart: { after: discardedThrough },
      });

      for (const count of [2, 3, 4]) {
        discardedThrough += step;
        current = yield* checkFeed(port, current);
        expect(current.gaps).toHaveLength(count);
        current = yield* checkFeed(port, current);
      }

      expect(current.gaps?.at(-1)?.waitUntil).toBe(at + 3_600_000);
      const before = requests;
      yield* TestClock.adjust(3_599_999);
      current = yield* checkFeed(port, current);
      expect(requests).toBe(before);
      yield* TestClock.adjust(1);
      current = yield* checkFeed(port, current);
      expect(current.gaps?.at(-1)?.restart?.after).toBe(discardedThrough);
    })
);

it.effect.prop(
  "A restart must reread the boundary, reject an older high or a different first step and never ask about skipped letters while stopped",
  { at: epoch, fault: Schema.Literals(["boundary", "oldest", "high"]) },
  ({ at, fault }) =>
    Effect.gen(function* changed() {
      yield* TestClock.setTime(at);
      let calls = 0;

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("asked while stopped"),
        page: () =>
          Effect.sync(() => {
            calls += 1;

            if (calls === 1) {
              return {
                bounds: { discardedThrough: 8, high: 13, oldest: 10 },
                kind: "gap",
                reason: "expired",
              } as const;
            }

            return {
              bounds: {
                discardedThrough: fault === "boundary" ? 7 : 8,
                high: fault === "high" ? 12 : 13,
                oldest: fault === "oldest" ? 11 : 10,
              },
              events: [],
              kind: "page",
            } as const;
          }),
        retired: () => Effect.die("asked about a letter during recovery"),
      };

      const letter = {
        at: at - 900_000,
        id: "prior",
        judged: at - 100_000,
        mailbox: "known" as const,
        number: 1,
        overtaken: at - 800_000,
        recipient: "box",
        sender: "sender",
        verdict: "skipped" as const,
      };

      const first = yield* checkFeed(port, {
        ...startNotes([]),
        letters: [letter],
      });

      const stopped = yield* checkFeed(port, first);
      expect(stopped.gaps?.at(-1)?.reason).toBe("unknown");
      expect((yield* checkFeed(port, stopped)).gaps).toEqual(stopped.gaps);
      expect(calls).toBe(2);

      const restarted = yield* checkFeed(
        {
          ...port,
          page: () =>
            Effect.succeed({
              bounds: { discardedThrough: 8, high: 13, oldest: 10 },
              events: [event(10)],
              kind: "page",
            }),
        },
        first
      );

      expect(restarted.gaps?.at(-1)?.restart?.after).toBe(8);
      expect(
        yield* reload(JSON.stringify({ ...first, version: 1 })).pipe(
          Effect.isFailure
        )
      ).toBe(true);
      expect(
        yield* reload(JSON.stringify({ ...startNotes([]), version: 2 })).pipe(
          Effect.isFailure
        )
      ).toBe(true);
    })
);

it.effect.prop(
  "A gap during rollback verification stops at the saved position, including on the hourly trail",
  { at: epoch, which: Schema.Literals(["recent", "older", "tail"]) },
  ({ at, which }) =>
    Effect.gen(function* verify() {
      yield* TestClock.setTime(at);
      const old = event(5);
      const recent = event(12);
      const prior = { ...startNotes([recent]), doubt: true, older: [old] };
      let calls = 0;
      const stop = { older: 3, recent: 2, tail: 4 }[which];

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("stopped"),
        page: (cursor) =>
          Effect.sync(() => {
            calls += 1;

            if (calls === stop) {
              expect(cursor).toBe(
                { older: 4, recent: 11, tail: undefined }[which]
              );

              return {
                bounds: { discardedThrough: 15, high: 15 },
                kind: "gap",
                reason: "expired",
              } as const;
            }

            return { events: [], kind: "legacy" } as const;
          }),
        retired: () => Effect.succeed(new Map()),
      };

      const lost = yield* checkFeed(port, prior);
      expect(calls).toBe(stop);
      expect(lost.gaps?.[0]).toMatchObject({ after: 12, discardedThrough: 15 });
      expect(lost.recent).toEqual([recent]);
    })
);

it.effect.prop(
  "An older server starts at the tail but never abandons a saved position, including after a restart",
  { at: epoch, high: integer(5, 75) },
  ({ at, high }) =>
    Effect.gen(function* legacy() {
      yield* TestClock.setTime(at);

      const rows = Array.from({ length: high }, (_, i) => ({
        ...event(i + 1),
        at,
        id: String(i + 1),
      }));

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("not overdue"),
        page: (cursor, limit) => {
          const after = cursor ?? 0;

          return Effect.succeed(
            after > high
              ? { kind: "refused" }
              : { events: rows.slice(after, after + limit), kind: "legacy" }
          );
        },
        retired: () => Effect.succeed(new Map()),
      };

      const fresh = yield* checkFeed(port);
      expect(fresh.recent).toEqual(rows.slice(-1));
      expect(fresh.problem).toBeUndefined();
      const prior = yield* checkFeed(port, startNotes(rows.slice(0, 2)));
      expect(prior.letters.map((letter) => letter.number)).toEqual(
        rows.slice(2).map((row) => row.seq)
      );
      expect(prior.problem).toBeUndefined();

      const gap = {
        after: 1,
        at,
        discardedThrough: 2,
        high: 3,
        id: `${at}-1`,
        reason: "expired" as const,
        restart: { after: 2, at, high: 3 },
      };

      const resumed = yield* checkFeed(port, {
        ...startNotes([]),
        floor: 2,
        gaps: [gap],
        version: 2,
      });

      expect(resumed.recent).toEqual(rows.slice(2));
      expect(resumed.gaps).toEqual([gap]);
      expect(resumed.problem).toBeUndefined();
    })
);

it.effect.prop(
  "Manual recovery uses only the current log and preserves every new loss",
  {
    at: epoch,
    seq: integer(2, 900),
    stopReason: Schema.Literals(["generation", "unknown"]),
  },
  ({ at, seq, stopReason }) =>
    Effect.gen(function* verify() {
      yield* TestClock.setTime(at);
      const step = event(seq);
      const bounds = { discardedThrough: seq + 3000, high: seq + 5000 };

      const stop = {
        ...bounds,
        after: seq,
        at,
        id: `${at}-1`,
        reason: stopReason,
      };

      const saved = {
        ...startNotes([step]),
        doubt: true,
        gaps: [stop],
        version: 2 as const,
      };

      const command = { ...stop, resume: { at, by: "operator", id: stop.id } };
      const rows = [event(1), step, event(seq + 1)];

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("unexpected"),
        page: (cursor, limit) =>
          Effect.succeed({
            events: rows
              .filter((row) => row.seq > (cursor ?? 0))
              .slice(0, limit),
            kind: "legacy",
          }),
        retired: () => Effect.succeed(new Map()),
      };

      expect((yield* checkFeed(port, saved)).gaps).toEqual([stop]);

      const windowed = {
        ...port,
        page: () =>
          Effect.succeed({ bounds, events: [], kind: "page" } as const),
      };

      const replay = yield* checkFeed(windowed, { ...saved, gaps: [command] });

      const expired = yield* readRestartPage(
        {
          ...port,
          page: () =>
            Effect.succeed({
              bounds: {
                ...bounds,
                discardedThrough: bounds.discardedThrough + 1,
              },
              kind: "gap",
              reason: "expired",
            } as const),
        },
        replay
      );

      expect(expired.gaps?.map((g) => g.reason)).toEqual([
        stopReason,
        "expired",
      ]);

      const previous = Array.from({ length: 3 }, (_, i) => ({
        ...stop,
        id: `${at - 1}-${i + 1}`,
        reason: "expired" as const,
        restart: { after: seq, at, high: seq },
      }));

      for (const recent of [[], [{ ...step, id: "other" }], [step]]) {
        const restart = yield* checkFeed(port, {
          ...saved,
          gaps: [...previous, command],
          recent,
        });

        const after = recent[0] === step ? seq : 0;
        expect(restart.gaps?.slice(0, -1)).toEqual(previous);
        expect(restart.gaps?.at(-1)?.restart).toMatchObject({
          after,
          high: after,
        });
        const read = yield* readRestartPage(port, restart);
        expect(read.recent).toEqual(after === 0 ? rows : rows.slice(1));
        expect(read.behind).toBe(false);
        expect(feedLines(feedFact(read, new Map()), at).join(" ")).toContain(
          `restarted after ${after}. Recorded`
        );

        for (const reason of ["expired", "generation", "unknown"] as const) {
          const again = {
            ...port,
            page: () =>
              Effect.succeed({ bounds, kind: "gap", reason } as const),
          };

          const halted = yield* readRestartPage(again, restart);
          expect(halted.gaps).toHaveLength(5);
          expect(halted.gaps?.at(-1)).toMatchObject({ after, reason });
          expect(halted.doubt).toBe(true);

          if (reason === "expired") {
            const history = previous.map((g) => ({ ...g, reason: stopReason }));

            const loss = {
              ...halted,
              gaps: [...history, ...(halted.gaps ?? []).slice(-2)],
            };

            const repeated = yield* checkFeed(again, loss);
            expect(repeated.gaps).toEqual(loss.gaps);

            const recovering = yield* checkFeed(windowed, loss);

            expect(recovering.gaps?.at(-1)?.restart?.after).toBe(
              bounds.discardedThrough
            );

            const stopped = yield* readRestartPage(
              {
                ...port,
                page: () =>
                  Effect.succeed({
                    bounds,
                    kind: "gap",
                    reason: "generation",
                  } as const),
              },
              recovering
            );

            expect(stopped.gaps).toHaveLength(6);
            expect(stopped.gaps?.at(-1)?.reason).toBe("generation");
          }
        }
      }
    })
);

it.effect.prop(
  "A refused legacy cursor stays recorded without a new digest line; a full first page after restart is not the tail",
  { at: epoch, floor: integer(1, 900) },
  ({ at, floor }) =>
    Effect.gen(function* pages() {
      yield* TestClock.setTime(at);

      const rows = Array.from({ length: 101 }, (_, i) => ({
        ...event(floor + i + 1),
        at,
        id: String(i),
      }));

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("unexpected"),
        page: (cursor, limit) =>
          Effect.succeed(
            cursor !== undefined && cursor > floor + 101
              ? { kind: "refused" }
              : {
                  events: rows
                    .filter((row) => row.seq > (cursor ?? 0))
                    .slice(0, limit),
                  kind: "legacy",
                }
          ),
        retired: () => Effect.succeed(new Map()),
      };

      const refused = yield* checkFeed(port, startNotes([event(floor + 104)]));
      expect(refused.problem).toBe("InvalidCursor");
      expect(refused.recent).toEqual([event(floor + 104)]);
      expect(
        feedLines(feedFact(refused, new Map()), at).join(" ")
      ).not.toContain("InvalidCursor");

      const gap = {
        after: 0,
        at,
        discardedThrough: floor,
        high: floor + 101,
        id: `${at}-1`,
        reason: "expired" as const,
      };

      const restart = yield* checkFeed(port, {
        ...startNotes([]),
        gaps: [gap],
        version: 2,
      });

      expect(restart.floor).toBe(floor);
      const read = yield* checkFeed(port, restart);
      expect(read.recent.at(-1)?.seq).toBe(floor + 101);
      expect(read.letters).toHaveLength(101);
    })
);

it.effect.prop(
  "Repeated loss during one catch-up counts every saved restart and waits the whole hour even as older starts age out",
  { at: epoch, step: integer(3, 30) },
  ({ at, step }) =>
    Effect.gen(function* repeated() {
      let floor = step;
      let requests = 0;

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("unexpected"),
        page: (cursor) =>
          Effect.sync(() => {
            requests += 1;

            const bounds = {
              discardedThrough: floor,
              high: floor + 500,
              oldest: floor + 1,
            };

            return cursor !== undefined && cursor < floor
              ? ({ bounds, kind: "gap", reason: "expired" } as const)
              : ({ bounds, events: [event(floor + 1)], kind: "page" } as const);
          }),
        retired: () => Effect.succeed(new Map()),
      };

      yield* TestClock.setTime(at);
      let notes = yield* checkFeed(port, startNotes([]));

      for (const count of [1, 2, 3]) {
        const started = yield* checkFeed(port, notes);
        floor += step;
        yield* TestClock.adjust("1 minute");
        notes = yield* reload(JSON.stringify(yield* checkFeed(port, started)));
        expect(notes.gaps).toHaveLength(1);
        expect(notes.gaps?.[0]?.previous).toHaveLength(count);
        expect(notes.gaps?.[0]?.at).toBe(at);
      }

      const waiting = yield* checkFeed(port, notes);
      const until = at + 3_780_000;
      expect(waiting.gaps?.[0]?.waitUntil).toBe(until);
      const before = requests;
      yield* TestClock.setTime(until - 1);

      const still = yield* checkFeed(
        port,
        yield* reload(JSON.stringify(waiting))
      );

      expect(requests).toBe(before);
      expect(still.gaps?.[0]?.waitUntil).toBe(until);
      yield* TestClock.adjust(1);
      expect((yield* checkFeed(port, still)).gaps?.[0]?.restart?.after).toBe(
        floor
      );
    })
);

const roundtrip = Schema.decodeEffect(Schema.fromJsonString(AlarmJournal));

it.effect.prop(
  "The alarm records the old position before restart, keeps replay for held readers and extends a loss only during catch-up",
  {
    at: epoch,
    delta: integer(0, 3_599_999),
    during: Schema.Boolean,
    end: integer(3, 3000),
  },
  ({ at, delta, end, during }) =>
    Effect.gen(function* expiry() {
      yield* TestClock.setTime(at);
      let floor = end;
      let calls = 0;

      const port: FeedPort<never, never> = {
        ask: () => Effect.die("replay triggered a letter check"),
        page: (after, limit) =>
          Effect.sync(() => {
            calls += 1;

            const bounds = {
              discardedThrough: floor,
              high: floor + 5,
              oldest: floor + 3,
            };

            if (after !== undefined && after < floor) {
              return { bounds, kind: "gap", reason: "expired" } as const;
            }

            const events = [event(floor + 3), event(floor + 5)]
              .filter((e) => e.seq > (after ?? floor))
              .slice(0, limit)
              .map((e) => ({ ...e, at, id: String(e.seq) }));

            return { bounds, events, kind: "page" } as const;
          }),
        retired: () => Effect.succeed(new Map()),
      };

      const before = { ...startNotes([event(1)]), older: [event(1)] };
      const stopped = yield* checkFeed(port, before);
      expect(stopped.recent).toEqual(before.recent);
      expect(stopped.gaps).toEqual([
        {
          after: 1,
          at,
          discardedThrough: end,
          high: end + 5,
          id: `${at}-1`,
          oldest: end + 3,
          reason: "expired",
        },
      ]);
      expect(calls).toBe(1);

      const resumed = yield* checkFeed(
        port,
        yield* reload(JSON.stringify(stopped))
      );

      expect(resumed.gaps?.[0]).toMatchObject({
        restart: { after: end, at, high: end + 5 },
      });
      expect(resumed.older).toEqual([]);
      expect(resumed.recent).toEqual([]);
      const back = yield* reload(JSON.stringify(resumed));
      const last = during ? back : yield* checkFeed(port, back);

      if (!during) {
        expect(last.recent.map((e) => e.seq)).toEqual([end + 3, end + 5]);
        expect(last.letters.map((l) => l.historical)).toEqual([true, true]);
      }

      floor += 10;
      yield* TestClock.setTime(at + delta);
      const again = yield* checkFeed(port, yield* reload(JSON.stringify(last)));
      expect(again.gaps).toHaveLength(during ? 1 : 2);
      expect(again.gaps?.at(-1)).toMatchObject({
        after: during ? 1 : end + 5,
        at: during ? at : at + delta,
        ...(during
          ? { previous: [{ after: end, at, high: end + 5 }] }
          : undefined),
        discardedThrough: floor,
        id: during ? `${at}-1` : `${at + delta}-2`,
        reason: "expired",
      });
      const count = calls;

      const continued = yield* checkFeed(
        port,
        yield* reload(JSON.stringify(again))
      );

      expect(calls).toBe(count + 1);
      expect(continued.gaps?.at(-1)?.restart?.after).toBe(floor);
    })
);

it.effect.prop(
  "Only the desk gets a gap warning once even with both reader incidents open; missing ownership refuses startup",
  {
    at: epoch,
    reason: Schema.Literals(["expired", "generation", "unknown"]),
  },
  ({ at, reason }) =>
    Effect.gen(function* routing() {
      const config = {
        ...settings,
        mailboxFeed: true as const,
        owners: { readers: settings.musterDesk },
      };

      expect(Schema.is(AlarmSettings)(config)).toBe(true);
      expect(Schema.is(AlarmSettings)({ ...config, owners: {} })).toBe(false);
      expect(
        Schema.is(AlarmSettings)({
          ...config,
          owners: { "readers.traffic-gap": "exact" },
        })
      ).toBe(true);
      expect(
        alarmRecipients(
          {
            ...config,
            owners: { readers: "owner", "readers.traffic-gap": "exact" },
          },
          "readers.traffic-gap",
          "warn"
        )
      ).toEqual(["exact"]);
      expect(
        alarmRecipients(
          { ...config, owners: { readers: "owner" } },
          "readers.traffic-gap",
          "warn"
        )
      ).toEqual(["owner"]);
      const output = recorder();

      const open = {
        context: { lastSent: at, severity: "warn" as const, since: at },
        value: "firing" as const,
      };

      const alarms = { "readers.crowd": open, "readers.stuck": open };

      const gap = {
        after: 5,
        at,
        discardedThrough: 10,
        high: 10,
        id: `${at}-1`,
        reason,
      };

      const facts = {
        ...healthy,
        mailboxFeed: feedFact({ ...startNotes([]), gaps: [gap] }, new Map()),
      };

      let outbox = JSON.stringify(emptyJournal);

      const ports = {
        ...output.ports,
        traffic: {
          load: Effect.suspend(() => roundtrip(outbox).pipe(Effect.orDie)),
          save: (journal: typeof AlarmJournal.Type) =>
            Effect.sync(() => {
              outbox = JSON.stringify(journal);
            }),
        },
      };

      const first = yield* alarmCycle(
        { ...emptyJournal, alarms },
        facts,
        at,
        config,
        ports
      );

      expect(JSON.stringify(first)).not.toContain(gap.id);
      expect(outbox).toContain(gap.id);

      const next = yield* alarmCycle(
        yield* roundtrip(JSON.stringify(first)),
        facts,
        at + 10_000_000,
        config,
        ports
      );

      expect(next.alarms).toMatchObject(alarms);

      for (const elapsed of [86_399_999, 86_400_000, 172_800_000]) {
        yield* alarmCycle(next, facts, at + elapsed, config, ports);

        const late = output.sent.filter(
          (item) =>
            item.key === "readers.traffic-gap" &&
            item.text.includes("after a day")
        );

        expect(late).toHaveLength(
          reason === "expired" && elapsed >= 86_400_000 ? 1 : 0
        );
      }

      const warnings = output.sent.filter(
        (item) =>
          item.key === "readers.traffic-gap" &&
          !item.text.includes("after a day")
      );

      expect(warnings).toHaveLength(1);

      if (reason !== "expired") {
        expect(warnings[0]?.text).toContain("stays stopped");
        expect(warnings[0]?.text).toContain(
          "node stacks/nest/cli.ts alarm-resume-gap"
        );
      }

      expect(warnings[0]?.recipients).toEqual([config.musterDesk]);
      expect(warnings[0]?.text).toContain(
        reason === "expired" ? "didn't see steps 6 to 10" : "stopped"
      );
    })
);
