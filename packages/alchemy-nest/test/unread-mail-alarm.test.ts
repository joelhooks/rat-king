import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { STRANDED_MAIL_MS } from "../../../stacks/nest/alarm-stranded.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { healthy, MINUTE, recorder, runTicks } from "./maintenance-fixtures.ts";

const at = 1_800_000_000_000;

const DAY = 24 * 60 * MINUTE;

const NAME = "reader-a";

const KEYS = [`mail.stranded/${NAME}`, `mail.owner/${NAME}`] as const;

type Read = "drained" | "failed" | "missed" | "waiting";

const sighting = (
  now: number,
  read: Exclude<Read, "missed">
): typeof WakeSighting.Type => ({
  alive: true,
  configured: true,
  health:
    read === "failed"
      ? null
      : {
          complete: true,
          lastAck: null,
          lease: {
            expiresAt: now + MINUTE,
            generation: 1,
            holder: "session-invalid",
            pane: null,
          },
          oldestWake:
            read === "drained"
              ? null
              : {
                  at: at - STRANDED_MAIL_MS - 1,
                  id: "fixture-id",
                  sender: "sender-invalid",
                },
          quietUnacked: 0,
        },
  lastTurnAt: at - STRANDED_MAIL_MS - 1,
  name: NAME,
  owner: "reader-owner",
  retired: read === "failed" ? null : false,
  session: "session-invalid",
  unackedMinutes: 15,
});

const tick = (now: number, read: Read) => ({
  at: now,
  facts: {
    ...healthy,
    wakes: read === "missed" ? [] : [sighting(now, read)],
  },
});

it.effect.prop(
  "failed or missed reads neither clear, drop nor repeat a firing mail alarm; the next good read decides",
  {
    drained: Schema.Boolean,
    reads: Schema.Array(Schema.Literals(["failed", "missed"])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20)
    ),
  },
  ({ drained, reads }) =>
    Effect.gen(function* heldThroughFailures() {
      const { ports, sent } = recorder();

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting")],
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
            drained ? "drained" : "waiting"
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
  "a stranded warning nobody could check for a day expires without a notice",
  { read: Schema.Literals(["failed", "missed"]) },
  ({ read }) =>
    Effect.gen(function* expires() {
      const { ports, sent } = recorder();

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting"), tick(at + DAY - 1, read)],
        ports
      );

      expect(firing.alarms[KEYS[0]]?.value).toBe("firing");

      const seen = yield* runTicks(firing, [tick(at + DAY, "waiting")], ports);
      expect(seen.alarms[KEYS[0]]?.context.since).toBe(at);
      sent.length = 0;
      const expired = yield* runTicks(firing, [tick(at + DAY, read)], ports);
      expect(expired.alarms[KEYS[0]]).toBeUndefined();
      expect(sent).toEqual([]);
    })
);
