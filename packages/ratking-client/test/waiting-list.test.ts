import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { waitingList } from "../src/waiting-list.ts";

const earlier = {
  ask: false,
  cc: false,
  did: "did:example:a",
  from: "peer",
  id: "shared",
  quiet: false,
  woke: true,
};

it.prop(
  "only named questions count as shown, including 101 total or 101 after the full entries",
  [Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 1 }))],
  ([senders]) => {
    for (const count of [101, 121]) {
      const list = waitingList();

      const questions = Array.from({ length: count }, (_, index) => ({
        ...earlier,
        ask: true,
        did: `did:example:${index % senders}`,
        from: `person-${index % senders}`,
        id: `q-${String(index).padStart(3, "0")}`,
        wakeReason: "ask",
      }));

      for (let index = 0; index < 21; index += 1) {
        list.addNewestFirst({
          ...earlier,
          id: `ordinary-${index}`,
          wakeReason: "to",
        });
      }

      for (const question of questions) {
        list.addNewestFirst(question);
        list.addNewestFirst(question);
      }

      const result = list.render(0);
      const lines = result.content.split("\n");
      const shown = questions.slice(0, 120);
      expect(result.messages).toEqual(
        shown.map(({ did, id }) => ({ did, id }))
      );
      expect(lines.filter((line) => line.includes(" · id "))).toHaveLength(20);

      const groups = lines.filter((line) =>
        line.startsWith("- More questions from ")
      );

      expect(groups).toHaveLength(senders);

      for (let index = 0; index < senders; index += 1) {
        const sender = `person-${index}`;

        const ids = shown
          .slice(20)
          .filter((q) => q.from === sender)
          .map((q) => JSON.stringify(q.id));

        expect(groups).toContain(
          `- More questions from "${sender}" (${ids.length}): ${ids.join(", ")}`
        );
      }

      for (const question of shown) {
        expect(result.content.split(JSON.stringify(question.id))).toHaveLength(
          2
        );
      }

      expect(result.content).not.toContain("q-120");
      expect(
        result.content.includes("1 more question. Run ratking inbox")
      ).toBe(count === 121);
      expect(result.content).toContain("21 more");
    }
  }
);

it.prop(
  "quiet, copied and unknown mail fill spare lines but never trigger a turn",
  [Schema.Literals(["quiet", "cc", "unknown", "missing", "not-woken"])],
  ([kind]) => {
    const list = waitingList();
    list.addNewestFirst({
      ...earlier,
      cc: kind === "cc",
      quiet: kind === "quiet",
      woke: kind !== "not-woken",
      ...(kind === "missing"
        ? undefined
        : { wakeReason: kind === "unknown" ? "other" : "to" }),
    });
    const result = list.render(0);
    expect(result.triggerTurn).toBe(false);
    expect(result.messages).toHaveLength(1);
  }
);

it.prop(
  "a full quiet backlog leaves room for direct asks and distinct senders sharing an id, without listing duplicates twice",
  [Schema.Int.check(Schema.isBetween({ maximum: 2500, minimum: 21 }))],
  ([count]) => {
    const list = waitingList();

    for (let n = count; n > 0; n -= 1) {
      list.addNewestFirst({ ...earlier, id: String(n), quiet: true });
    }

    const ask = { ...earlier, ask: true, wakeReason: "ask" };

    const retry = {
      ...earlier,
      did: "did:example:b",
      wakeReason: "reply",
    };

    list.addNewestFirst(ask);
    list.addNewestFirst(retry);
    list.addNewestFirst(retry);
    const result = list.render(0);
    expect(result.triggerTurn).toBe(true);
    expect(result.messages).toEqual([
      { did: ask.did, id: ask.id },
      { did: retry.did, id: retry.id },
      ...Array.from({ length: 18 }, (_, i) => ({
        did: earlier.did,
        id: String(count - i),
      })),
    ]);
    expect(result.content).toContain("earlier ask");
    expect(result.content).toContain(`${count - 18} more`);
  }
);
