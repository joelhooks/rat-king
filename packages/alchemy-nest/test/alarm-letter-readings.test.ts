import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { startNotes } from "../../../stacks/nest/alarm-feed.ts";
import {
  feedFact,
  feedLines,
  feedReadings,
} from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  ASKED_MAILBOXES,
  DAY_MS,
  OVERTAKEN_MS,
  waitingMailboxes,
} from "../../../stacks/nest/alarm-letters.ts";
import type {
  FeedNotesValue,
  LetterValue,
} from "../../../stacks/nest/alarm-letters.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
} from "../../../stacks/nest/alarm.ts";
import { healthy, recorder, settings } from "./maintenance-fixtures.ts";
import { epoch, integer, minute } from "./nest-rule-generators.ts";

const journalText = Schema.fromJsonString(AlarmJournal);

const notes: FeedNotesValue = { ...startNotes([]), behind: false };

const owned = {
  ...settings,
  owners: { ...settings.owners, letters: "keeper", store: "keeper" },
} as const;

const letterOf = (
  id: string,
  at: number,
  extra: Partial<LetterValue> = {}
): LetterValue => ({
  at,
  id,
  mailbox: "known",
  number: 1,
  recipient: "did:web:box.invalid",
  sender: "did:web:sender.invalid",
  ...extra,
});

const named = (text: string) => text.match(/letter-\d+/gu) ?? [];

const Step = Schema.Struct({
  behind: Schema.Boolean,
  crash: Schema.Boolean,
  found: integer(0, 5),
  settled: integer(0, 3),
});

it.effect.prop(
  "Every passed-over letter is named to its owner once, and again only when a crash lost the journal",
  { start: epoch, steps: Schema.NonEmptyArray(Step) },
  ({ start, steps }) =>
    Effect.gen(function* once() {
      const output = recorder();
      let journal = emptyJournal;
      let open: readonly LetterValue[] = [];
      let raised: number | undefined;
      let now = start;
      let count = 0;
      let announced: number | undefined;
      const told: string[] = [];

      for (const { behind, crash, found, settled } of steps) {
        now += minute;
        const judged = now;

        const first = count + 1;
        count += found;

        const fresh = Array.from({ length: found }, (_, index) =>
          letterOf(`letter-${first + index}`, judged - DAY_MS, {
            judged,
            verdict: "skipped",
          })
        );

        open = [...open.slice(settled), ...fresh];
        raised = found === 0 ? raised : now;

        const before = output.sent.length;

        const next = yield* alarmCycle(
          yield* Schema.encodeEffect(journalText)(journal).pipe(
            Effect.flatMap(Schema.decodeEffect(journalText))
          ),
          {
            ...healthy,
            mailboxFeed: feedFact(
              {
                ...notes,
                behind,
                letters: open,
                ...(raised === undefined ? undefined : { raised }),
              },
              new Map([["did:web:box.invalid", "box"]])
            ),
          },
          now,
          owned,
          output.ports
        );

        const fires = output.sent
          .slice(before)
          .filter(
            ({ key, text }) =>
              key === "letters.skipped" && text.startsWith("🚨")
          );

        for (const { recipients, text } of fires) {
          expect(recipients).toEqual(["keeper"]);
          expect(text).toContain("box: ");
          told.push(...named(text));
        }

        if (!behind) {
          expect(told).toEqual(
            expect.arrayContaining(
              open
                .filter((letter) => letter.judged === judged)
                .map(({ id }) => id)
            )
          );
        }

        const due = !behind && open.length > 0 && raised !== announced;
        expect(fires).toHaveLength(Number(due));
        announced = due && !crash ? raised : announced;
        journal = crash ? journal : next;
      }

      expect(output.pages).toEqual([]);

      const again = output.sent.length;

      for (const wait of [1, 200, 1500]) {
        now += wait * minute;

        journal = yield* alarmCycle(
          journal,
          {
            ...healthy,
            mailboxFeed: feedFact(
              {
                ...notes,
                letters: open,
                ...(raised === undefined ? undefined : { raised }),
              },
              new Map()
            ),
          },
          now,
          owned,
          output.ports
        );
      }

      expect(
        output.sent
          .slice(again)
          .filter(
            ({ key, text }) =>
              key === "letters.skipped" && text.startsWith("🚨")
          ).length
      ).toBeLessThanOrEqual(1);
    })
);

it.effect.prop(
  "Each loss of events is reported once to its owner and clears after a day",
  { blind: Schema.Boolean, gap: integer(1, 1300), start: epoch },
  ({ blind, gap, start }) =>
    Effect.gen(function* losses() {
      const output = recorder();
      let journal = emptyJournal;
      const second = start + gap * minute;

      for (let now = start; now <= second + 2 * DAY_MS; now += 50 * minute) {
        journal = yield* alarmCycle(
          journal,
          {
            ...healthy,
            mailboxFeed: feedFact(
              { ...notes, loss: { at: now >= second ? second : start, blind } },
              new Map()
            ),
          },
          now,
          owned,
          output.ports
        );
      }

      const sent = output.sent.filter(({ key }) => key === "store.rewound");
      expect(sent.map(({ text }) => text.slice(0, 1))).toEqual(
        ["🚨", "🚨", "✅"].map((mark) => mark.slice(0, 1))
      );
      expect(sent.map(({ recipients }) => recipients)).toEqual([
        ["keeper"],
        ["keeper"],
        ["keeper"],
      ]);
      expect(journal.alarms["store.rewound"]?.value).not.toBe("firing");
      expect(sent[0]?.text.includes("not checked again")).toBe(blind);
    }),
  { arbitrary: { runs: 20 } }
);

it.prop(
  "The question whether a reader sits on its mail goes round all mailboxes with waiting letters of the last day",
  [integer(0, 70), integer(0, 5), epoch],
  ([count, others, now]) => {
    const waiting = Array.from({ length: count }, (_, index) =>
      letterOf("letter-1", now - OVERTAKEN_MS - index, {
        recipient: `box-${index}`,
      })
    );

    const aside = Array.from({ length: others }, (_, index) => [
      letterOf("letter-1", now - OVERTAKEN_MS + 1, {
        recipient: `young-${index}`,
      }),
      letterOf("letter-1", now - DAY_MS, { recipient: `old-${index}` }),
    ]).flat();

    const current = { ...notes, letters: [...aside, ...waiting] };
    const asked: string[] = [];

    for (let done = 0; done < count; done += ASKED_MAILBOXES) {
      const names = waitingMailboxes(current, now);
      expect(names).toHaveLength(Math.min(count, ASKED_MAILBOXES));
      asked.push(...names);
      Object.assign(current, { asked: names.at(-1) });
    }

    expect(new Set(asked)).toEqual(
      new Set(waiting.map(({ recipient }) => recipient))
    );
    expect(waitingMailboxes({ ...current, behind: true }, now)).toEqual([]);
    expect(waitingMailboxes({ ...current, doubt: true }, now)).toEqual([]);
  }
);

it.prop(
  "The message and the digest say what kind of mailbox and what kind of finding it is, and how many letters they leave out",
  [
    Schema.Array(
      Schema.Struct({
        box: integer(0, 7),
        mailbox: Schema.Literals(["known", "new", "unsure"]),
        verdict: Schema.Literals(["missing", "skipped", "unchecked"]),
      })
    ).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    epoch,
  ],
  ([found, now]) => {
    const letters = found.map(({ box, mailbox, verdict }, index) =>
      letterOf(`letter-${index}`, now, {
        judged: now + index,
        mailbox,
        recipient: `did:web:box-${box}.invalid`,
        verdict,
      })
    );

    const fact = feedFact(
      { ...notes, letters, raised: now },
      new Map(
        Array.from({ length: 8 }, (_, index) => [
          `did:web:box-${index}.invalid`,
          `box-${index}`,
        ])
      )
    );

    const reading = feedReadings(fact, now)["letters.skipped"];
    const evidence = reading.status === "firing" ? reading.evidence : "";
    const boxes = [...new Set(found.map(({ box }) => box).toReversed())];
    const shown = boxes.slice(0, 5);

    const kept = shown.flatMap((box) =>
      letters
        .toReversed()
        .filter(({ recipient }) => recipient === `did:web:box-${box}.invalid`)
        .slice(0, 5)
    );

    expect(named(evidence)).toEqual(kept.map(({ id }) => id));
    expect(evidence.includes("mailboxes, listed in the digest")).toBe(
      boxes.length > 5
    );
    expect(evidence).toContain(`${found.length} waiting although`);

    for (const [verdict, words] of [
      ["missing", "no longer in the mailbox"],
      ["unchecked", "could not be asked"],
    ] as const) {
      expect(evidence.includes(words)).toBe(
        kept.some((letter) => letter.verdict === verdict)
      );
    }

    for (const [mailbox, words] of [
      ["known", "moved to a new host"],
      ["new", "never read a letter before"],
      ["unsure", "name may be new"],
    ] as const) {
      expect(evidence.includes(words)).toBe(
        found.some(
          (item) => item.mailbox === mailbox && shown.includes(item.box)
        )
      );
    }

    const lines = feedLines(fact, 0);
    expect(named(lines.join("\n"))).toEqual(
      letters
        .toReversed()
        .slice(0, 20)
        .map(({ id }) => id)
    );
    expect(lines.at(-1)?.endsWith(" more passed-over letters")).toBe(
      found.length > 20
    );
  }
);

it.prop(
  "A letter left in a retired mailbox never warns, but the digest keeps it on a line with its recipient, sender and age until it is gone",
  [
    Schema.Array(
      Schema.Struct({ box: integer(0, 5), hours: integer(0, 160) })
    ).check(Schema.isMaxLength(20)),
    Schema.Array(integer(0, 5)),
    epoch,
  ],
  ([found, retired, now]) => {
    const letters = found.map(({ box, hours }, index) =>
      letterOf(`letter-${index}`, now - hours * 60 * minute, {
        judged: now,
        recipient: `did:web:box-${box}.invalid`,
        verdict: "skipped",
      })
    );

    const fact = feedFact(
      {
        ...notes,
        letters,
        raised: now,
        retired: Object.fromEntries(
          retired.map((box) => [`did:web:box-${box}.invalid`, now])
        ),
      },
      new Map([
        ["did:web:sender.invalid", "some-desk"],
        ...Array.from(
          { length: 6 },
          (_, box) => [`did:web:box-${box}.invalid`, `box-${box}`] as const
        ),
      ])
    );

    const reading = feedReadings(fact, now)["letters.skipped"];
    const active = found.filter(({ box }) => !retired.includes(box)).length;

    expect(reading.status).toBe(active === 0 ? "ok" : "firing");

    if (reading.status === "firing") {
      expect(reading.evidence).toContain(`${active} waiting although`);
      expect(
        retired.some((box) => reading.evidence.includes(`box-${box}`))
      ).toBe(false);
    }

    const lines = feedLines(fact, now);
    expect(lines).toHaveLength(found.length);

    for (const [index, { box, hours }] of found.entries()) {
      const age =
        hours < 48 ? `${hours} h old` : `${Math.floor(hours / 24)} days old`;

      const own = lines.filter((line) =>
        line.includes(`: letter-${index} from some-desk at `)
      );

      expect(own).toHaveLength(1);
      expect(own[0]?.split(": letter-")[0]).toBe(
        retired.includes(box)
          ? `passed-over letter in the retired mailbox box-${box}, ${age}`
          : `passed-over letter in box-${box}`
      );
    }
  }
);

it.prop(
  "The digest says when the check has no result, is catching up or holds a full mailbox",
  [Schema.Boolean, Schema.Boolean, Schema.Boolean],
  ([behind, doubt, full]) => {
    const fact = feedFact(
      { ...notes, behind, doubt, full: full ? { "did:web:a.invalid": 1 } : {} },
      new Map([["did:web:a.invalid", "box-a"]])
    );

    const lines = feedLines(fact, 0);
    expect(lines).toHaveLength(Number(behind || doubt) + Number(full));
    expect(lines.join("\n").includes("catching up")).toBe(behind || doubt);
    expect(lines.join("\n").includes("box-a")).toBe(full);
    expect(feedLines(null, 0)).toHaveLength(1);
    expect(feedReadings(fact, 0)["letters.skipped"].status).toBe(
      behind || doubt ? "unknown" : "ok"
    );
    expect(feedReadings(fact, 0)["store.rewound"].status).toBe(
      doubt ? "unknown" : "ok"
    );

    for (const missing of [null, undefined]) {
      expect(feedReadings(missing, 0)).toEqual({
        "letters.skipped": { status: "unknown" },
        "store.rewound": { status: "unknown" },
      });
    }
  }
);
