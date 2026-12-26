import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { MAIL_MESSAGE, shownAs, shownInHistory } from "../src/pending.ts";
import { waitingDisplay } from "../src/waiting-display.ts";

it.effect.prop(
  "Pi waits for this displayed list without claiming a same-ID letter was read",
  [Schema.Boolean, Schema.Boolean],
  ([triggerTurn, switchAway]) =>
    Effect.gen(function* display() {
      const base = {
        id: "one",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "custom_message" as const,
      };

      const entries: SessionEntry[] = [
        {
          ...base,
          content: "previous",
          customType: MAIL_MESSAGE,
          details: { did: "other", id: "a" },
          display: true,
        },
      ];

      let scans = 0;

      let current = () => {
        scans += 1;

        return entries;
      };

      const sent: SessionEntry[] = [];

      const show = waitingDisplay(
        () => current,
        (notice, options) => {
          expect(options.triggerTurn).toBe(triggerTurn);
          sent.push({ ...base, ...notice, id: "two" });
          entries.push(
            { ...base, ...notice, display: false, id: "hidden" },
            { ...base, ...notice, content: "truncated", id: "short" },
            { ...base, ...notice, details: { ...notice.details }, id: "older" }
          );
        }
      );

      const task = yield* show({
        content: "waiting",
        messages: [
          { did: "first", id: "a" },
          { did: "second", id: "b" },
        ],
        triggerTurn,
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust("10 seconds");
      expect(scans).toBeLessThan(15);
      expect(task.pollUnsafe()).toBeUndefined();
      expect(sent).toHaveLength(1);

      if (switchAway) {
        current = () => entries;
      }

      entries.push(...sent);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(task)).toBe(!switchAway);
      const shown = shownInHistory(entries);
      expect(shownAs(shown, "a")).toEqual({ did: "other" });
      expect(shown.has("b")).toBe(false);
    })
);
