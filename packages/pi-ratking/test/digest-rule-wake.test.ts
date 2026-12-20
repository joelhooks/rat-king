import { it } from "@effect/vitest";
import { Reasons } from "@rat-king/ratking-client/attend";
import { Schema } from "effect";
import { expect } from "vitest";

import { inbox } from "../src/pending.ts";
import type { FlushDelivery, PendingMail } from "../src/pending.ts";

const Hold = Schema.Literals(["rule", "cc", "ruleless"]);

type HoldValue = typeof Hold.Type;

interface Flush {
  readonly ids: readonly string[];
  readonly tick: number;
  readonly wakes: boolean;
}

const reasonFor = (hold: HoldValue) => {
  if (hold === "rule") {
    return Reasons.lever({ facts: ["digest"], rule: "desk-batch" });
  }

  return hold === "cc"
    ? Reasons.intent({ facts: ["cc", "digest"] })
    : Reasons.lever({ facts: ["digest"] });
};

const recorder = () => {
  const flushes: Flush[] = [];
  let tick = 0;

  const box = inbox({
    digest: (mails, _variant, delivery?: FlushDelivery) => {
      flushes.push({
        ids: mails.map((mail) => mail.id),
        tick,
        wakes: delivery?.triggerTurn === true,
      });
    },
    show: (mail, _deliverAs, triggerTurn) => {
      flushes.push({ ids: [mail.id], tick, wakes: triggerTurn === true });
    },
  });

  return {
    box,
    flushes,
    tick: (at: number) => {
      tick += 1;
      box.tick(at);
    },
  };
};

const held = (
  id: string,
  hold: HoldValue,
  minutes: number,
  holdUntil?: number
): PendingMail => {
  const mail: PendingMail = {
    cc: hold === "cc",
    content: id,
    details: {},
    digestMinutes: minutes,
    id,
    notBefore: minutes * 60_000,
    reason: reasonFor(hold),
  };

  return holdUntil === undefined ? mail : { ...mail, holdUntil };
};

it.prop(
  "a window's flush wakes once with only the rule-held messages, after a separate quiet delivery of everything else",
  [
    Schema.Array(Hold).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
    Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
    Schema.Array(
      Schema.Int.check(Schema.isBetween({ maximum: 90 * 60_000, minimum: 0 }))
    ),
  ],
  ([holds, minutes, extraTicks]) => {
    const window = minutes * 60_000;
    const run = recorder();
    const ids = holds.map((_, index) => `m${String(index)}`);
    const ruleIds = ids.filter((_, index) => holds[index] === "rule");

    run.tick(0);

    for (const [index, id] of ids.entries()) {
      run.box.take(held(id, holds[index] ?? "cc", minutes), "digest");
    }

    for (const at of [...extraTicks, window, window + 60_000].toSorted(
      (a, b) => a - b
    )) {
      run.tick(at);
    }

    const wakes = run.flushes.filter((flush) => flush.wakes);
    const flushed = run.flushes.flatMap((flush) => flush.ids);

    expect(flushed.toSorted()).toEqual(ids.toSorted());
    expect(wakes.flatMap((flush) => flush.ids).toSorted()).toEqual(
      ruleIds.toSorted()
    );
    expect(wakes).toHaveLength(ruleIds.length > 0 ? 1 : 0);

    for (const wake of wakes) {
      const sameTick = run.flushes.filter((flush) => flush.tick === wake.tick);

      expect(sameTick.at(-1)).toBe(wake);
    }
  }
);

it("a window holding one rule-held message still wakes", () => {
  const run = recorder();

  run.tick(0);
  run.box.take(held("only", "rule", 2), "digest");
  run.tick(120_000);

  expect(run.flushes).toEqual([{ ids: ["only"], tick: 2, wakes: true }]);
});

it("an expiry flush that takes the only rule-held message leaves nothing to wake and loses nothing", () => {
  const run = recorder();

  run.tick(0);
  run.box.take(held("expiring", "rule", 2, 30_000), "digest");
  run.box.take(held("copy", "cc", 2), "digest");
  run.box.flushHeld(30_000);
  run.tick(120_000);
  run.tick(180_000);

  expect(run.flushes.flatMap((flush) => flush.ids).toSorted()).toEqual([
    "copy",
    "expiring",
  ]);
  expect(run.flushes.some((flush) => flush.wakes)).toBe(false);
});
