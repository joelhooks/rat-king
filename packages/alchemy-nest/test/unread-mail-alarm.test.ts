import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { STRANDED_MAIL_MS } from "../../../stacks/nest/alarm-stranded.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { healthy, MINUTE, recorder, runTicks } from "./maintenance-fixtures.ts";

const at = 1_800_000_000_000;

const DAY = 24 * 60 * MINUTE;

const RENOTIFY = 120 * MINUTE;

const NAME = "reader-a";

const KEYS = [`mail.stranded/${NAME}`, `mail.owner/${NAME}`] as const;

type Read =
  | "blind"
  | "blind-drained"
  | "blind-partial"
  | "drained"
  | "failed"
  | "missed"
  | "waiting";

const isBlind = (read: Read) => read.startsWith("blind");

const sighting = (
  now: number,
  read: Exclude<Read, "missed">,
  name = NAME
): typeof WakeSighting.Type => ({
  ...(isBlind(read) ? undefined : { alive: true, session: "session-invalid" }),
  configured: true,
  health:
    read === "failed"
      ? null
      : {
          complete: read !== "blind-partial",
          lastAck: null,
          lease: {
            expiresAt: now + MINUTE,
            generation: 1,
            holder: "session-invalid",
            pane: null,
          },
          oldestWake:
            read !== "waiting" && read !== "blind"
              ? null
              : {
                  at: at - STRANDED_MAIL_MS - 1,
                  id: "fixture-id",
                  sender: "sender-invalid",
                },
          quietUnacked: 0,
        },
  lastTurnAt: at - STRANDED_MAIL_MS - 1,
  name,
  owner: "reader-owner",
  retired: read === "failed" ? null : false,
  unackedMinutes: 15,
});

const tick = (
  now: number,
  read: Read,
  others: readonly string[] = [],
  partial = isBlind(read)
) => ({
  at: now,
  facts: {
    ...healthy,
    readers: { complete: !partial, seen: [] },
    wakes: [
      ...(read === "missed" ? [] : [sighting(now, read)]),
      ...others.map((name) => sighting(now, "waiting", name)),
    ],
  },
});

const Unchecked = Schema.Literals([
  "blind",
  "blind-partial",
  "failed",
  "missed",
]);

it.effect.prop(
  "reads that fail, miss a name or cannot see its reader neither clear, drop nor repeat a firing mail alarm; the next good read decides, even while another host cannot be read",
  {
    good: Schema.Literals(["blind-drained", "drained", "waiting"]),
    partial: Schema.Boolean,
    reads: Schema.Array(Unchecked).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20)
    ),
  },
  ({ good, partial, reads }) =>
    Effect.gen(function* heldThroughFailures() {
      const { ports, sent } = recorder();
      const drained = good !== "waiting";

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting", [], partial)],
        ports
      );

      expect(sent.map(({ key }) => key).toSorted()).toEqual(KEYS.toSorted());
      sent.length = 0;

      const held = yield* runTicks(
        firing,
        reads.map((read, index) => tick(at + (index + 1) * MINUTE, read)),
        ports
      );

      expect(sent).toEqual([]);

      for (const key of KEYS) {
        expect(held.alarms[key]).toEqual(firing.alarms[key]);
      }

      yield* runTicks(
        held,
        [
          tick(
            at + (reads.length + 1) * MINUTE,
            good,
            [],
            partial || isBlind(good)
          ),
        ],
        ports
      );

      expect(sent).toHaveLength(drained ? KEYS.length : 0);
      expect(new Set(sent.map(({ key }) => key))).toEqual(
        new Set(drained ? KEYS : [])
      );
      expect(sent.every(({ text }) => text.startsWith("✅"))).toBe(true);
    })
);

it.effect.prop(
  "a mail alarm nobody could check for a day after its last warning expires without a notice, whatever another name's reads say",
  {
    other: Schema.Boolean,
    read: Unchecked,
    reminded: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 0 })),
  },
  ({ other, read, reminded }) =>
    Effect.gen(function* expires() {
      const { ports, sent } = recorder();
      const others = other ? ["reader-b"] : [];
      const last = at + reminded * RENOTIFY;

      const firing = yield* runTicks(
        emptyJournal,
        [
          ...Array.from({ length: reminded + 1 }, (_, index) =>
            tick(at + index * RENOTIFY, "waiting")
          ),
          tick(last + DAY - 1, read, others),
        ],
        ports
      );

      for (const key of KEYS) {
        expect(firing.alarms[key]?.value).toBe("firing");
        expect(firing.alarms[key]?.context.lastSent).toBe(last);
      }

      const seen = yield* runTicks(
        firing,
        [tick(last + DAY, "waiting")],
        ports
      );

      sent.length = 0;

      const expired = yield* runTicks(
        firing,
        [tick(last + DAY, read, others)],
        ports
      );

      for (const key of KEYS) {
        expect(seen.alarms[key]?.context.since).toBe(at);
        expect(expired.alarms[key]?.value ?? "ok").toBe("ok");
        expect(sent.map((notice) => notice.key)).not.toContain(key);
      }
    })
);

it.effect.prop(
  "a reader with no heartbeat retires its alarm at once when every host was read or heartbeats are off",
  {
    minutes: Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 1 })),
    off: Schema.Boolean,
  },
  ({ minutes, off }) =>
    Effect.gen(function* closed() {
      const { ports, sent } = recorder();

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting")],
        ports
      );

      sent.length = 0;
      const gone = tick(at + minutes * MINUTE, "blind");

      const retired = yield* runTicks(
        firing,
        [
          {
            ...gone,
            facts: {
              ...gone.facts,
              readers: off ? null : { complete: true, seen: [] },
            },
          },
        ],
        ports
      );

      for (const key of KEYS) {
        expect(retired.alarms[key]?.value ?? "ok").toBe("ok");
      }

      expect(sent).toEqual([]);
    })
);

it.effect.prop(
  "a configured reader that is absent still pages while its host cannot be read",
  {
    minutes: Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 16 })),
    unread: Schema.Boolean,
  },
  ({ minutes, unread }) =>
    Effect.gen(function* absent() {
      const { pages, ports, sent } = recorder();
      const { health, ...seen } = sighting(at, "blind");

      const facts = {
        ...healthy,
        readers: { complete: !unread, seen: [] },
        wakes: [
          {
            ...seen,
            health: health && {
              ...health,
              lease: null,
              oldestUndeliveredAt: at - minutes * MINUTE,
              undelivered: 1,
            },
            page: true,
          },
        ],
      };

      yield* runTicks(
        emptyJournal,
        [
          { at, facts },
          { at: at + 11 * MINUTE, facts },
        ],
        ports
      );

      expect(sent.map(({ key }) => key)).toEqual([`reader.absent/${NAME}`]);
      expect(pages).toHaveLength(1);
    })
);
