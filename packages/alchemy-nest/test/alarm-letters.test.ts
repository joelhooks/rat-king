import { it } from "@effect/vitest";
import { Arbitrary, Effect, Match, Schema } from "effect";
import { flow } from "effect/Function";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import { checkFeed, startNotes } from "../../../stacks/nest/alarm-feed.ts";
import type { FeedPort } from "../../../stacks/nest/alarm-feed.ts";
import {
  feedFact,
  feedReadings,
} from "../../../stacks/nest/alarm-letter-readings.ts";
import {
  ALL_LETTERS,
  ASKED_AGAIN,
  FEED_OVERLAP,
  FeedEvent,
  KEEP_LETTER_MS,
  letterKey,
  MAILBOX_LETTERS,
  OVERTAKEN_MS,
  readEvents,
  waitingMailboxes,
} from "../../../stacks/nest/alarm-letters.ts";
import type {
  Answer,
  FeedEventValue,
  FeedNotesValue,
  LetterValue,
} from "../../../stacks/nest/alarm-letters.ts";
import { integer, minute } from "./nest-rule-generators.ts";

const START = 1_800_000_000_000;

const LATE_MS = 5 * minute;

const fields = Object.keys(FeedEvent.fields);

const boxNames = ["box-a", "box-b"] as const;

type BoxName = (typeof boxNames)[number];

interface Stored {
  readonly at: number;
  readonly id: string;
  readonly listed?: true;
  readonly number: number;
  readonly state: "accepted" | "delivered" | "expired";
  readonly taken?: { readonly at: number; readonly number: number };
}

interface Box {
  readonly letters: readonly Stored[];
  readonly number: number;
  readonly outbox: readonly Omit<FeedEventValue, "seq">[];
}

interface Store {
  readonly boxes: Readonly<Record<BoxName, Box>>;
  readonly feed: readonly FeedEventValue[];
  readonly next: number;
}

interface Model {
  readonly start: number;
}

interface World {
  asked: string[];
  readonly closed: Set<string>;
  clockNumbers: boolean;
  readonly expired: Set<string>;
  letters: number;
  lost: boolean;
  notes: FeedNotesValue;
  now: number;
  saved: Store;
  store: Store;
  readonly told: Set<string>;
  readonly unmarked: Set<string>;
}

const emptyBox: Box = { letters: [], number: 0, outbox: [] };

const eventAt = (seq: number): FeedEventValue => ({
  at: START - 1000 + seq,
  id: `before-${seq}`,
  number: seq,
  recipient: "elsewhere",
  sender: "sender",
  seq,
  state: "queued",
});

const newWorld = (): World => {
  const store: Store = {
    boxes: { "box-a": emptyBox, "box-b": emptyBox },
    feed: [eventAt(1)],
    next: 2,
  };

  return {
    asked: [],
    clockNumbers: false,
    closed: new Set(),
    expired: new Set(),
    letters: 0,
    lost: false,
    notes: { ...startNotes([eventAt(1)]), listed: true },
    now: START,
    saved: store,
    store,
    told: new Set(),
    unmarked: new Set(),
  };
};

const boxOf = (world: World, letter: Pick<LetterValue, "recipient">) =>
  letter.recipient === "box-a"
    ? world.store.boxes["box-a"]
    : world.store.boxes["box-b"];

const setBox = (world: World, name: BoxName, box: Partial<Box>) => {
  world.store = {
    ...world.store,
    boxes: {
      ...world.store.boxes,
      [name]: { ...world.store.boxes[name], ...box },
    },
  };
};

const flush = (world: World, name: BoxName, gap: number, before = Infinity) => {
  const { outbox } = world.store.boxes[name];
  const ready = outbox.filter((event) => event.at <= before);
  let { next } = world.store;

  const events = ready.map((event) => {
    const seq = next;
    next += 1 + gap;

    return { ...event, seq };
  });

  world.store = {
    ...world.store,
    feed: [...world.store.feed, ...events],
    next,
  };
  setBox(world, name, { outbox: outbox.slice(ready.length) });
};

const pass = (world: World, minutes: number) => {
  world.now += minutes * minute;

  for (const name of boxNames) {
    flush(world, name, 0, world.now - LATE_MS);
  }
};

const nextNumber = (world: World, name: BoxName) => {
  const { number } = world.store.boxes[name];

  return world.clockNumbers ? Math.max(number + 1, world.now) : number + 1;
};

const record = (
  world: World,
  name: BoxName,
  letters: readonly Stored[],
  { id, number, state }: { id: string; number: number; state: string }
) => {
  setBox(world, name, {
    letters,
    number,
    outbox: [
      ...world.store.boxes[name].outbox,
      { at: world.now, id, number, recipient: name, sender: "sender", state },
    ],
  });
};

const send = (world: World, box: BoxName) => {
  world.letters += 1;
  const id = `letter-${world.letters}`;
  const number = nextNumber(world, box);

  record(
    world,
    box,
    [
      ...world.store.boxes[box].letters,
      { at: world.now, id, number, state: "accepted" },
    ],
    { id, number, state: "accepted" }
  );
};

const take = (world: World, box: BoxName, index: number, expire = false) => {
  const { letters } = world.store.boxes[box];
  const waiting = letters.filter(({ state }) => state === "accepted");
  const chosen = waiting[index % Math.max(waiting.length, 1)];

  if (chosen === undefined) {
    return;
  }

  if (expire) {
    world.expired.add(chosen.id);
  }

  const number = nextNumber(world, box);
  const expired = world.expired.has(chosen.id);
  const state = expired ? "expired" : "delivered";

  const taken: Stored = {
    ...chosen,
    state,
    ...(expired ? undefined : { taken: { at: world.now, number } }),
  };

  world.closed.add(chosen.id);
  record(
    world,
    box,
    letters.map((letter) => (letter.id === chosen.id ? taken : letter)),
    { id: chosen.id, number, state }
  );
};

const stored = (world: World, letter: Pick<LetterValue, "id" | "recipient">) =>
  boxOf(world, letter).letters.find(({ id }) => id === letter.id);

const answerFor = (world: World, letter: LetterValue): Answer => {
  const found = stored(world, letter);

  if (found === undefined) {
    return "missing";
  }

  if (found.state !== "accepted" || world.expired.has(letter.id)) {
    return "settled";
  }

  return found.listed === true ? "listed" : "waiting";
};

const allInUse = {
  retired: () => Effect.succeed(new Map<string, boolean>()),
};

const feedPage = (
  feed: readonly FeedEventValue[],
  cursor: number | undefined,
  limit: number
) =>
  Effect.sync(() => {
    const after = cursor ?? 0;
    const high = feed.at(-1)?.seq ?? 0;
    const oldest = feed[0]?.seq;

    return after > high
      ? ({ kind: "refused" } as const)
      : ({
          bounds: {
            discardedThrough: 0,
            high,
            ...(oldest === undefined ? undefined : { oldest }),
          },
          events: feed.filter(({ seq }) => seq > after).slice(0, limit),
          kind: "page",
        } as const);
  });

it.effect.prop(
  "a later delivery starts the skipped-letter clock even if every such delivery then fails",
  { box: Schema.Literals(boxNames), offset: integer(0, 1000) },
  ({ box: recipient, offset }) =>
    Effect.gen(function* alternating() {
      const events: FeedEventValue[] = [];
      let notes = startNotes([]);

      const port: FeedPort<never, never> = {
        ...allInUse,
        ask: () => Effect.succeed("waiting"),
        page: (after, limit) => feedPage(events, after, limit),
      };

      for (let tick = 0; tick < 15; tick += 1) {
        const at = START + tick * minute;
        const ordinal = Math.ceil(tick / 2);
        const id = `letter-${ordinal}`;

        const later =
          tick % 2 === 1 ? ["accepted", "queued", "delivered"] : ["failed"];

        const states = tick === 0 ? ["accepted", "queued"] : later;

        for (const state of states) {
          events.push({
            ...eventAt(events.length + 1),
            at,
            id,
            number: offset + ordinal + 1,
            recipient,
            state,
          });
        }

        yield* TestClock.setTime(at);
        notes = yield* checkFeed(port, notes);

        const reading = feedReadings(feedFact(notes, new Map()), at)[
          "letters.skipped"
        ];

        if (tick < 11) {
          expect(reading.status).toBe("ok");
        } else {
          expect(reading.status).toBe("firing");
          expect(reading.status === "firing" && reading.evidence).toContain(
            "letter-0"
          );
          expect(notes.raised).toBe(START + 11 * minute);
        }
      }
    })
);

const portOf = (world: World): FeedPort<never, never> => ({
  ...allInUse,
  ask: (letter) =>
    Effect.sync(() => {
      const answer = answerFor(world, letter);

      if (answer === "settled") {
        expect(world.asked).not.toContain(letter.id);
        world.asked.push(letter.id);
      }

      if (answer === "listed") {
        world.told.add(letter.id);
      }

      world.unmarked.delete(letter.id);

      return answer;
    }),
  page: (after, limit) => feedPage(world.store.feed, after, limit),
});

const arrival = (
  recipient: string,
  number: number,
  at: number,
  id = `letter-${number}`
): FeedEventValue => ({
  at,
  id,
  number,
  recipient,
  sender: "sender",
  seq: number,
  state: "accepted",
});

const boxEvent = (
  seq: number,
  id: string,
  state: string,
  minutes: number
): FeedEventValue => ({
  ...arrival("box-a", seq, START + minutes * minute, id),
  state,
});

const inFeed = (world: World, id: string, state: string) =>
  world.store.feed.some((event) => event.id === id && event.state === state);

const overtakenBy = (world: World, letter: LetterValue | Stored, box: Box) =>
  box.letters.some(
    ({ id, number, taken }) =>
      number > letter.number &&
      taken !== undefined &&
      world.now - taken.at >= OVERTAKEN_MS &&
      inFeed(world, id, "delivered")
  );

const requireVerdict = (world: World, letter: LetterValue) => {
  const box = boxOf(world, letter);
  const found = stored(world, letter);

  if (letter.verdict === "missing") {
    expect(found).toBeUndefined();
  } else {
    expect(letter.verdict).toBe("skipped");
    expect(found).toMatchObject({ state: "accepted" });
    expect(found?.listed).toBeUndefined();
  }

  if (!world.lost) {
    expect(overtakenBy(world, letter, box)).toBe(true);
    expect(letter.mailbox).toBe(
      box.letters.some(
        ({ taken }) => taken !== undefined && taken.number < letter.number
      )
        ? "known"
        : "new"
    );
  }
};

const verdictsOf = ({ letters }: FeedNotesValue) =>
  new Map(
    letters.flatMap((letter) =>
      letter.verdict === undefined ? [] : [[letterKey(letter), letter] as const]
    )
  );

const lossGone = (world: World) => {
  const known = world.notes.recent.slice(-FEED_OVERLAP);

  const live = world.store.feed
    .filter(({ seq }) => seq >= (known[0]?.seq ?? 0))
    .slice(0, known.length);

  return JSON.stringify(live, fields) !== JSON.stringify(known, fields);
};

const requireComplete = (world: World) => {
  const named = new Set(
    [...verdictsOf(world.notes).values()].map(({ id }) => id)
  );

  for (const name of boxNames) {
    const box = world.store.boxes[name];

    for (const letter of box.letters) {
      if (
        letter.state === "accepted" &&
        letter.listed !== true &&
        !world.closed.has(letter.id) &&
        !world.unmarked.has(letter.id) &&
        overtakenBy(world, letter, box)
      ) {
        expect(named).toContain(letter.id);
      }
    }
  }
};

const runCheck = (world: World) =>
  Effect.gen(function* run() {
    world.now += 1;
    yield* TestClock.setTime(world.now);
    const before = world.notes;
    const gone = lossGone(world);
    world.notes = yield* checkFeed(portOf(world), before);
    const reported = world.notes.loss?.at !== before.loss?.at;
    expect(reported).toBe(gone && before.doubt);
    expect(world.notes.doubt).toBe(gone && !before.doubt);

    const old = verdictsOf(before);

    const fresh = [...verdictsOf(world.notes)].filter(([key]) => !old.has(key));

    if (world.notes.behind || world.notes.doubt) {
      expect(fresh).toEqual([]);
    } else {
      requireComplete(world);
    }

    expect(world.notes.raised).toBe(
      fresh.length > 0 ? world.now : before.raised
    );

    for (const [, letter] of fresh) {
      requireVerdict(world, letter);
    }
  });

const listedIn = ({ boxes }: Store) =>
  new Set(
    boxNames.flatMap((name) =>
      boxes[name].letters.flatMap(({ id, listed }) =>
        listed === true ? [id] : []
      )
    )
  );

const lose = (world: World) => {
  const after = listedIn(world.saved);

  for (const id of listedIn(world.store)) {
    if (world.told.has(id) && !after.has(id)) {
      world.unmarked.add(id);
    }
  }

  world.store = world.saved;
  world.asked = [];
  world.told.clear();
  world.lost = true;
};

const box = Schema.Literals(boxNames);

const Step = Schema.TaggedUnion({
  Check: {},
  Clock: {},
  Expire: { box, index: integer(0, 5) },
  Flush: { box, gap: integer(0, 2) },
  List: { box },
  Lose: {},
  Save: {},
  Send: { box },
  Take: { box, index: integer(0, 5) },
  Wait: { minutes: integer(1, 12) },
});

const Common = Schema.Union([
  Step.cases.Send,
  Step.cases.Take,
  Step.cases.Wait,
  Step.cases.Check,
]);

const Steps = Schema.Array(Schema.Union([Common, Common, Common, Step])).check(
  Schema.isMinLength(20),
  Schema.isMaxLength(60)
);

const act = (world: World, step: typeof Step.Type) =>
  Match.valueTags(step, {
    Check: () => runCheck(world),
    Clock: () =>
      Effect.sync(() => {
        world.clockNumbers = true;
      }),
    Expire: ({ box: name, index }) =>
      Effect.sync(() => {
        take(world, name, index, true);
      }),
    Flush: ({ box: name, gap }) =>
      Effect.sync(() => {
        flush(world, name, gap);
      }),
    List: ({ box: name }) =>
      Effect.sync(() => {
        setBox(world, name, {
          letters: world.store.boxes[name].letters.map((letter) => ({
            ...letter,
            listed: true,
          })),
        });
      }),
    Lose: () =>
      Effect.sync(() => {
        lose(world);
      }),
    Save: () =>
      Effect.sync(() => {
        world.saved = world.store;
      }),
    Send: ({ box: name }) =>
      Effect.sync(() => {
        send(world, name);
      }),
    Take: ({ box: name, index }) =>
      Effect.sync(() => {
        take(world, name, index);
      }),
    Wait: ({ minutes }) =>
      Effect.sync(() => {
        pass(world, minutes);
      }),
  });

const command = (step: typeof Step.Type): AsyncCommand<Model, World> => ({
  check: () => true,
  run: flow(
    (_model: Model, world: World) => act(world, step),
    Effect.provide(TestClock.layer()),
    Effect.runPromise
  ),
  toString: () => JSON.stringify(step),
});

const check = command(Step.cases.Check.make({}));

const settle = Array.from({ length: 6 }, () => [
  command(Step.cases.Wait.make({ minutes: 6 })),
  check,
]).flat();

const inTurn = Array.from({ length: 16 }, () => [
  command(Step.cases.Wait.make({ minutes: 1 })),
  check,
]).flat();

const drive = (world: World, commands: readonly AsyncCommand<Model, World>[]) =>
  Effect.promise(
    asyncModelRun.bind(
      undefined,
      () => ({ model: { start: START }, real: world }),
      commands
    )
  );

it.effect.prop(
  "The alarm names the letters that a later one overtook and no others, through late events, listed letters, clock numbers and a store that goes back, even one that loses only the mark of a listed letter",
  { steps: Arbitrary.schema(Steps) },
  ({ steps }) =>
    Effect.gen(function* overtaken() {
      const world = newWorld();
      yield* drive(world, [...steps.map(command), ...settle, ...inTurn]);
      expect(world.notes).toMatchObject({ behind: false, doubt: false });
      expect([...world.unmarked].filter((id) => !world.closed.has(id))).toEqual(
        []
      );
      requireComplete(world);

      for (const letter of verdictsOf(world.notes).values()) {
        const found = stored(world, letter);
        expect(["accepted", undefined]).toContain(found?.state);
        expect(found?.listed).toBeUndefined();
      }
    }),
  { arbitrary: { runs: 1500 } }
);

const wait = (minutes: number) => Step.cases.Wait.make({ minutes });

const checked = Step.cases.Check.make({});

it.effect(
  "A letter that expired before the store went back expires again, and overtakes nothing",
  () =>
    Effect.gen(function* expiredAgain() {
      const world = newWorld();
      yield* drive(
        world,
        [
          Step.cases.Send.make({ box: "box-a" }),
          Step.cases.Take.make({ box: "box-b", index: 0 }),
          checked,
          Step.cases.Send.make({ box: "box-b" }),
          Step.cases.Send.make({ box: "box-b" }),
          wait(1),
          Step.cases.Save.make({}),
          Step.cases.Take.make({ box: "box-a", index: 0 }),
          wait(4),
          Step.cases.Take.make({ box: "box-a", index: 0 }),
          wait(1),
          Step.cases.Expire.make({ box: "box-b", index: 3 }),
          wait(1),
          wait(1),
          wait(3),
          checked,
          checked,
          Step.cases.Lose.make({}),
          Step.cases.Take.make({ box: "box-b", index: 3 }),
          wait(1),
        ].map(command)
      );
      yield* drive(world, settle);
      expect(world.notes.loss?.blind).toBe(false);
      expect(
        world.store.boxes["box-b"].letters.map(({ id, state }) => [id, state])
      ).toEqual([
        ["letter-2", "accepted"],
        ["letter-3", "expired"],
      ]);
      expect(verdictsOf(world.notes).size).toBe(0);
    })
);

it.effect.prop(
  "When the store loses only the mark that a reader saw a letter listed, the alarm names the letter, and drops it once a reader lists it again",
  { back: Arbitrary.schema(Schema.Boolean) },
  ({ back }) =>
    Effect.gen(function* markLost() {
      const world = newWorld();
      const list = Step.cases.List.make({ box: "box-b" });
      yield* drive(
        world,
        [
          Step.cases.Send.make({ box: "box-b" }),
          Step.cases.Send.make({ box: "box-b" }),
          Step.cases.Take.make({ box: "box-b", index: 1 }),
          Step.cases.Save.make({}),
          list,
          wait(10),
          checked,
        ].map(command)
      );
      expect([...world.told]).toEqual(["letter-1"]);
      expect(verdictsOf(world.notes).size).toBe(0);
      expect(waitingMailboxes(world.notes, world.now)).toEqual([]);
      yield* drive(
        world,
        [Step.cases.Lose.make({}), wait(6), checked].map(command)
      );
      expect(world.notes.loss).toBeUndefined();
      expect([...verdictsOf(world.notes).values()]).toMatchObject([
        { id: "letter-1", judged: world.now, verdict: "skipped" },
      ]);
      const { raised } = world.notes;
      yield* drive(
        world,
        [...(back ? [list] : []), wait(1), checked].map(command)
      );
      expect(verdictsOf(world.notes).size).toBe(back ? 0 : 1);
      expect(world.notes.raised).toBe(raised);
    })
);

it.effect.prop(
  "After a loss that took a listed letter's arrival, the alarm asks again, and names the letter only when its mark is gone too",
  { kept: Arbitrary.schema(Schema.Boolean) },
  ({ kept }) =>
    Effect.gen(function* askedAgain() {
      const world = newWorld();
      const list = Step.cases.List.make({ box: "box-b" });
      const save = Step.cases.Save.make({});
      yield* drive(
        world,
        [
          checked,
          Step.cases.Send.make({ box: "box-b" }),
          Step.cases.Send.make({ box: "box-b" }),
          Step.cases.Take.make({ box: "box-b", index: 1 }),
          ...(kept ? [list, save] : [save, list]),
          wait(10),
          checked,
        ].map(command)
      );
      expect([...world.told]).toEqual(["letter-1"]);
      yield* drive(
        world,
        [
          Step.cases.Lose.make({}),
          Step.cases.Send.make({ box: "box-a" }),
          Step.cases.Flush.make({ box: "box-a", gap: 0 }),
          wait(6),
        ].map(command)
      );
      yield* drive(world, settle);
      expect(world.notes.loss?.blind).toBe(false);
      expect([...world.told]).toEqual(kept ? ["letter-1"] : []);
      expect(
        [...verdictsOf(world.notes).values()].map(({ id, verdict }) => [
          id,
          verdict,
        ])
      ).toEqual(kept ? [] : [["letter-1", "skipped"]]);
    })
);

it.effect(
  "A letter that failed before the store went back and is read after it hides an older one only until the next letter is read",
  () =>
    Effect.gen(function* hidden() {
      const shared = [
        boxEvent(1, "older", "accepted", 0),
        boxEvent(2, "newer", "accepted", 0),
      ];

      const world = newWorld();
      world.notes = { ...startNotes([]), listed: true };

      const read = Effect.fn(function* read(
        feed: readonly FeedEventValue[],
        minutes: number
      ) {
        world.store = { ...world.store, feed };
        yield* TestClock.setTime(START + minutes * minute);
        world.notes = yield* checkFeed(
          { ...portOf(world), ask: () => Effect.succeed("waiting") },
          world.notes
        );
      });

      const again = [...shared, boxEvent(3, "newer", "delivered", 13)];

      yield* read([...shared, boxEvent(3, "newer", "failed", 6)], 12);
      yield* read(again, 25);
      yield* read(again, 26);
      yield* read(again, 40);
      expect(world.notes.loss).toMatchObject({ blind: false });
      expect(verdictsOf(world.notes).size).toBe(0);

      yield* read(
        [
          ...again,
          boxEvent(4, "next", "accepted", 41),
          boxEvent(5, "next", "delivered", 42),
        ],
        52
      );
      expect(world.notes.letters).toMatchObject([
        { id: "older", verdict: "skipped" },
      ]);
    })
);

it.effect.prop(
  "A mailbox over the limit keeps its newest letters, says so, and raises nothing while its reader catches up in order",
  { extra: integer(1, 300) },
  ({ extra }) =>
    Effect.gen(function* backlog() {
      const world = newWorld();
      const count = MAILBOX_LETTERS + extra;
      send(world, "box-b");
      send(world, "box-b");
      take(world, "box-b", 1);

      for (let index = 0; index < count; index += 1) {
        send(world, "box-a");
        world.now += 1;
      }

      yield* drive(world, settle);

      const held = world.notes.letters.filter(
        ({ recipient }) => recipient === "box-a"
      );

      expect(held.map(({ id }) => id)).toEqual(
        world.store.boxes["box-a"].letters
          .slice(-MAILBOX_LETTERS)
          .map(({ id }) => id)
      );
      expect(Object.keys(world.notes.full)).toEqual(["box-a"]);

      for (let index = 0; index < count; index += 1) {
        take(world, "box-a", 0);

        if (index % 50 === 0) {
          yield* drive(world, [
            command(Step.cases.Wait.make({ minutes: 11 })),
            check,
          ]);
        }

        expect(
          [...verdictsOf(world.notes).values()].map(({ id }) => id)
        ).toEqual(["letter-1"]);
      }
    }),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "After a long pause no letter is judged before the alarm has caught up",
  { others: integer(900, 1100) },
  ({ others }) =>
    Effect.gen(function* catchUp() {
      const world = newWorld();
      send(world, "box-a");
      send(world, "box-a");
      send(world, "box-a");
      take(world, "box-a", 2);
      flush(world, "box-a", 0);

      for (let index = 0; index < others; index += 1) {
        send(world, "box-b");
      }

      flush(world, "box-b", 0);
      take(world, "box-a", 1);
      yield* drive(world, [
        command(Step.cases.Wait.make({ minutes: 11 })),
        check,
      ]);
      expect(world.notes.behind).toBe(true);
      yield* drive(world, [check]);
      expect(world.notes.behind).toBe(false);
      expect([...verdictsOf(world.notes).values()].map(({ id }) => id)).toEqual(
        ["letter-1"]
      );
    }),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "Any change to the last twenty events the alarm has read, or their loss, is a store that went back",
  {
    before: integer(0, 30),
    change: Schema.Literals(["replaced", "missing", "cut"]),
    known: integer(1, 40),
    place: integer(0, 19),
  },
  ({ before, change, known, place }) =>
    Effect.gen(function* changed() {
      const world = newWorld();

      const feed = Array.from({ length: before + known }, (_, index) =>
        eventAt(index + 1)
      );

      const last = feed.length - 1 - (place % Math.min(known, FEED_OVERLAP));
      const start = startNotes([eventAt(before + 1)]);
      world.store = { ...world.store, feed };
      world.notes = yield* checkFeed(portOf(world), start);
      expect(world.notes.doubt).toBe(false);

      const damaged = {
        cut: feed.slice(0, last),
        missing: feed.toSpliced(last, 1),
        replaced: feed.with(last, { ...eventAt(last + 1), id: "other" }),
      };

      world.store = { ...world.store, feed: damaged[change] };
      world.notes = yield* checkFeed(portOf(world), world.notes);
      expect(world.notes).toMatchObject({
        doubt: true,
        recent: feed.slice(-known),
      });
      world.notes = yield* checkFeed(portOf(world), world.notes);
      expect(world.notes.doubt).toBe(false);
      expect(world.notes.loss?.blind).toBe(last <= before);
    }),
  { arbitrary: { runs: 300 } }
);

it.effect.prop(
  "After a loss further back than the last hundred events the alarm carries on from an hourly one",
  { kept: integer(12, 199), read: integer(200, 280) },
  ({ kept, read }) =>
    Effect.gen(function* hourly() {
      const world = newWorld();

      const feed = Array.from({ length: read }, (_, index) => ({
        ...eventAt(index + 1),
        at: START + index * 5 * minute,
      }));

      world.store = { ...world.store, feed };
      const port = portOf(world);
      const notes = startNotes(feed.slice(0, 1));
      world.notes = yield* checkFeed(port, yield* checkFeed(port, notes));
      yield* checkFeed(port, world.notes);
      world.store = { ...world.store, feed: feed.slice(0, kept) };
      const doubt = yield* checkFeed(port, world.notes);
      const back = yield* checkFeed(port, doubt);
      expect(back).toMatchObject({ behind: true, loss: { blind: false } });
      const last = back.recent.at(-1)?.seq ?? 0;
      expect(last).toBeLessThanOrEqual(kept);
      expect(last).toBeGreaterThan(kept - 13);
    }),
  { arbitrary: { runs: 40 } }
);

it.effect.prop(
  "The alarm forgets letters after a week and holds at most the newest five thousand",
  { boxes: integer(26, 30), old: integer(1, 40) },
  ({ boxes, old }) =>
    Effect.sync(() => {
      const now = START + KEEP_LETTER_MS;

      const events = Array.from(
        { length: boxes * MAILBOX_LETTERS },
        (_, index) => arrival(`box-${index % boxes}`, index, START + 1 + index)
      );

      const { full, letters } = readEvents(
        startNotes([]),
        [
          ...Array.from({ length: old }, (_, index) =>
            arrival("old", index, START - index)
          ),
          ...events,
        ],
        now
      );

      expect(letters.map(({ at }) => at)).toEqual(
        events.slice(-ALL_LETTERS).map(({ at }) => at)
      );
      expect(Object.keys(full)).toHaveLength(boxes);
      expect(
        readEvents(
          { ...startNotes([]), full, letters },
          [],
          now + KEEP_LETTER_MS
        )
      ).toMatchObject({ full: {}, letters: [] });
    }),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "Without an answer or a list of known mailboxes the alarm still warns, and says so; a letter sent again starts over",
  { again: Schema.Boolean, numbers: integer(1, 1000) },
  ({ again, numbers }) =>
    Effect.gen(function* unsure() {
      const world = newWorld();

      world.store = {
        ...world.store,
        feed: [
          eventAt(1),
          { ...arrival("box-a", numbers, START, "early"), seq: 2 },
          { ...arrival("box-a", numbers + 1, START, "late"), seq: 3 },
          {
            ...arrival("box-a", numbers + 1, START, "late"),
            seq: 4,
            state: "delivered",
          },
          ...(again
            ? [{ ...arrival("box-a", numbers + 3, START, "early"), seq: 5 }]
            : []),
        ],
      };

      yield* TestClock.setTime(START + OVERTAKEN_MS);

      const notes = yield* checkFeed(
        { ...portOf(world), ask: () => Effect.succeed("unknown") },
        startNotes([eventAt(1)])
      );

      expect(notes.letters).toHaveLength(1);
      expect(notes.letters[0]?.verdict).toBe(again ? undefined : "unchecked");
      expect(notes.letters[0]?.mailbox).toBe(again ? "known" : "unsure");
    })
);

const verdictFor = {
  listed: undefined,
  missing: "missing",
  settled: undefined,
  unknown: "unchecked",
  waiting: "skipped",
} as const;

it.effect.prop(
  "A letter that is not settled is asked about again, behind new finds; the last answer counts, silence changes nothing, and it warns once",
  {
    answer: Schema.Literals([
      "listed",
      "missing",
      "settled",
      "unknown",
      "waiting",
    ]),
    before: Schema.Literals(["listed", "missing", "unknown", "waiting"]),
    others: integer(0, 25),
  },
  ({ answer, before, others }) =>
    Effect.gen(function* proof() {
      const event = (recipient: string, number: number, state: string) => ({
        ...arrival(recipient, number, START),
        state,
      });

      const feed: FeedEventValue[] = [
        event("box-a", 1, "accepted"),
        event("box-a", 2, "accepted"),
        { ...event("box-a", 2, "delivered"), seq: 3 },
      ];

      let reply: Answer = before;
      const asked: string[] = [];

      const port: FeedPort<never, never> = {
        ...allInUse,
        ask: ({ id, recipient }) =>
          Effect.sync(() => {
            asked.push(recipient);

            return id === "letter-1" ? reply : "waiting";
          }),
        page: (after, limit) => feedPage(feed, after, limit),
      };

      const first = START + OVERTAKEN_MS;
      yield* TestClock.setTime(first);
      const silent = before === "listed";
      const warned = yield* checkFeed(port, startNotes([]));
      expect(warned.raised).toBe(silent ? undefined : first);
      expect(warned.letters[0]?.verdict).toBe(verdictFor[before]);

      for (let index = 0; index < others; index += 1) {
        const number = 4 + index * 3;
        const recipient = `other-${index}`;

        feed.push(
          event(recipient, number, "accepted"),
          event(recipient, number + 1, "accepted"),
          { ...event(recipient, number + 1, "delivered"), seq: number + 2 }
        );
      }

      asked.length = 0;
      reply = answer;
      yield* TestClock.setTime(first + minute);
      let notes = yield* checkFeed(port, warned);
      const named = silent && (answer === "missing" || answer === "waiting");
      expect(notes.raised).toBe(
        others > 0 || named ? first + minute : warned.raised
      );
      expect(asked.indexOf("box-a")).toBe(others < 20 ? others : -1);

      for (let count = 2; count < others + 4; count += 1) {
        yield* TestClock.setTime(first + count * minute);
        notes = yield* checkFeed(port, notes);
      }

      const letter = notes.letters.find(({ id }) => id === "letter-1");
      const last = answer === "unknown" ? before : answer;

      expect(letter === undefined).toBe(answer === "settled");
      expect(letter?.verdict).toBe(verdictFor[last]);

      if (named) {
        expect(letter?.judged).toBeGreaterThan(first);
      } else {
        expect(letter?.judged).toBe(
          last === "listed" || last === "settled" ? undefined : first
        );
      }
    }),
  { arbitrary: { runs: 60 } }
);

const boxNumber = (recipient: string) => Number(recipient.slice(4));

const NameChange = Schema.Struct({
  box: integer(0, 44),
  find: Schema.Boolean,
  minutes: integer(1, 20),
  retired: Schema.Boolean,
  silent: Schema.Boolean,
});

it.effect.prop(
  "A letter in a mailbox in use is quiet for less than 15 minutes, and the alarm raises exactly when a letter starts to warn, also when its name was retired and is back",
  {
    count: integer(1, 45),
    start: Schema.Boolean,
    steps: Schema.Array(NameChange).check(Schema.isMaxLength(25)),
  },
  ({ count, start, steps }) =>
    Effect.gen(function* proof() {
      const feed: FeedEventValue[] = [];
      let now = START + OVERTAKEN_MS;

      const boxes = Array.from({ length: count }, () => ({
        answered: Number.NEGATIVE_INFINITY,
        inUse: start ? Number.NaN : now,
        silent: false,
      }));

      const find = (index: number) => {
        const seq = feed.length + 1;
        const at = now - OVERTAKEN_MS;

        feed.push(
          arrival(`box-${index}`, seq, at),
          arrival(`box-${index}`, seq + 1, at),
          {
            ...arrival(`box-${index}`, seq + 2, at, `letter-${seq + 1}`),
            state: "delivered",
          }
        );
      };

      const asked = new Set<string>();
      let latest: readonly string[] = [];

      const port: FeedPort<never, never> = {
        ask: () => Effect.succeed("waiting"),
        page: (after, limit) => feedPage(feed, after, limit),
        retired: (mailboxes) =>
          Effect.sync(() => {
            expect(mailboxes.length).toBeLessThanOrEqual(20);
            expect(new Set(mailboxes).size).toBe(mailboxes.length);
            latest = mailboxes;

            return new Map(
              mailboxes.flatMap((mailbox) => {
                const own = boxes[boxNumber(mailbox)];
                asked.add(mailbox);

                if (own === undefined || own.silent) {
                  return [];
                }

                const retired = Number.isNaN(own.inUse);
                own.answered = retired ? now : Number.NEGATIVE_INFINITY;

                return [[mailbox, retired] as const];
              })
            );
          }),
      };

      let notes = startNotes([]);
      let warned = new Set<string>();

      const look = Effect.fn(function* look() {
        const { raised } = notes;
        yield* TestClock.setTime(now);
        notes = yield* checkFeed(port, notes);
        const { letters } = feedFact(notes, new Map());

        for (const { judged, recipient, retired } of letters) {
          if (judged === now) {
            expect(latest).toContain(recipient);
          }

          const own = boxes[boxNumber(recipient)];
          const quiet = now - (own?.answered ?? 0) < 15 * minute;
          expect(retired === true).toBe(quiet);

          if (now - (own?.inUse ?? 0) >= 15 * minute) {
            expect(retired).toBeUndefined();
          }
        }

        const warning = letters.flatMap(({ id, retired }) =>
          retired === true ? [] : [id]
        );

        const started = warning.filter((id) => !warned.has(id));
        expect(notes.raised).toBe(started.length > 0 ? now : raised);
        expect(new Set(warning.slice(0, started.length))).toEqual(
          new Set(started)
        );
        warned = new Set(warning);
      });

      for (let index = 0; index < count; index += 1) {
        find(index);
      }

      for (const {
        box: drawn,
        find: finds,
        minutes,
        retired,
        silent,
      } of steps) {
        const number = drawn % count;
        const own = boxes[number];

        if (own !== undefined) {
          const kept = Number.isNaN(own.inUse) ? now : own.inUse;
          own.inUse = retired ? Number.NaN : kept;
          own.silent = silent;
        }

        if (finds) {
          find(number);
        }

        for (let left = minutes; left > 0; left -= 1) {
          yield* look();
          now += minute;
        }
      }

      for (let left = 0; left < 10; left += 1) {
        yield* look();
        now += minute;
      }

      asked.clear();

      for (let left = count; left > 0; left -= 20) {
        yield* look();
        now += minute;
      }

      expect(asked.size).toBe(count);
    })
);

it.effect.prop(
  "When one listed letter of a mailbox turns out unlisted, the others there are asked next, twenty per check; silence keeps them quiet and in turn",
  { count: integer(5, 60), silent: Arbitrary.schema(Schema.Boolean) },
  ({ count, silent }) =>
    Effect.gen(function* proof() {
      const feed = Array.from({ length: count + 1 }, (_, index) =>
        arrival("box-a", index + 1, START)
      );

      feed.push(
        {
          ...arrival("box-a", count + 2, START, `letter-${count + 1}`),
          state: "delivered",
        },
        arrival("box-b", count + 3, START),
        arrival("box-b", count + 4, START),
        {
          ...arrival("box-b", count + 5, START, `letter-${count + 4}`),
          state: "delivered",
        }
      );

      const answers = new Map<string, Answer>();
      const asked: string[] = [];

      const port: FeedPort<never, never> = {
        ...allInUse,
        ask: ({ recipient }) =>
          Effect.sync(() => {
            asked.push(recipient);

            return answers.get(recipient) ?? "listed";
          }),
        page: (after, limit) => feedPage(feed, after, limit),
      };

      let now = START + OVERTAKEN_MS;
      let notes = startNotes([]);

      const look = Effect.fn(function* look() {
        asked.length = 0;
        yield* TestClock.setTime(now);
        notes = yield* checkFeed(port, notes);
        now += minute;

        return verdictsOf(notes).size;
      });

      for (let left = count + 1; left > 0; left -= 20) {
        expect(yield* look()).toBe(0);
      }

      answers.set("box-a", "waiting");
      const first = yield* look();
      expect(first).toBeGreaterThanOrEqual(3);

      if (silent) {
        answers.set("box-a", "unknown").set("box-b", "unknown");

        for (let left = count - first; left > 0; left -= 20) {
          expect(yield* look()).toBe(first);
        }

        yield* look();
        expect(asked).toHaveLength(ASKED_AGAIN);
        expect(verdictsOf(notes).size).toBe(first);
      } else {
        for (let left = count - first; left > 0; left -= 20) {
          yield* look();
        }

        expect(verdictsOf(notes).size).toBe(count);
        answers.clear();

        for (let left = count + 1; left > 0; left -= ASKED_AGAIN) {
          yield* look();
        }

        expect(verdictsOf(notes).size).toBe(0);
        answers.set("box-a", "missing");
        const lost = yield* look();
        answers.clear();
        yield* look();
        expect(asked).toHaveLength(Math.min(count - lost + ASKED_AGAIN, 20));
        answers.set("box-a", "missing");

        for (let left = count + 1; left > 0; left -= ASKED_AGAIN) {
          yield* look();
        }

        yield* look();
        expect(verdictsOf(notes).size).toBe(count);
        expect(asked).toHaveLength(ASKED_AGAIN);
      }

      expect(
        [...verdictsOf(notes).values()].filter(
          ({ recipient }) => recipient === "box-b"
        )
      ).toEqual([]);
    }),
  { arbitrary: { runs: 60 } }
);

it.effect.prop(
  "A mailbox with both listed and unlisted letters costs no more than a few questions per check once each letter has its answer",
  { count: integer(21, 60) },
  ({ count }) =>
    Effect.gen(function* proof() {
      const feed = [
        ...Array.from({ length: count + 1 }, (_, index) =>
          arrival("box-a", index + 1, START)
        ),
        {
          ...arrival("box-a", count + 2, START, `letter-${count + 1}`),
          state: "delivered",
        },
      ];

      const unlisted = new Set<string>();
      let asked = 0;

      const port: FeedPort<never, never> = {
        ...allInUse,
        ask: ({ id }) =>
          Effect.sync(() => {
            asked += 1;

            return unlisted.has(id) ? "waiting" : "listed";
          }),
        page: (after, limit) => feedPage(feed, after, limit),
      };

      let now = START + OVERTAKEN_MS;
      let notes = startNotes([]);

      const look = Effect.fn(function* look(times: number) {
        for (let left = times; left > 0; left -= 1) {
          asked = 0;
          yield* TestClock.setTime(now);
          notes = yield* checkFeed(port, notes);
          now += minute;
        }

        return asked;
      });

      const half = feed.flatMap(({ id }, index) =>
        index % 2 === 0 ? [id] : []
      );

      for (const id of half) {
        unlisted.add(id);
      }

      expect(yield* look(Math.ceil(count / 20) + 1)).toBe(ASKED_AGAIN);
      unlisted.clear();
      yield* look(count);
      expect(verdictsOf(notes).size).toBe(0);

      for (const id of half) {
        unlisted.add(id);
      }

      yield* look(count);
      const named = verdictsOf(notes).size;
      expect(named).toBeGreaterThan(count / 2 - 1);

      for (let left = count; left > 0; left -= ASKED_AGAIN) {
        expect(yield* look(1)).toBe(ASKED_AGAIN);
      }

      expect(verdictsOf(notes).size).toBe(named);
    }),
  { arbitrary: { runs: 40 } }
);

it.effect.prop(
  "Letters that stay open or listed cost at most a few questions per check, whatever the answer, and every one of them gets its turn",
  {
    answer: Schema.Literals(["listed", "missing", "unknown", "waiting"]),
    count: integer(1, 40),
    late: integer(0, 200),
  },
  ({ answer, count, late }) =>
    Effect.gen(function* proof() {
      const feed = Array.from({ length: count }, (_, index) => {
        const number = index * 3 + 1;
        const recipient = `box-${index}`;

        return [
          arrival(recipient, number, START),
          arrival(recipient, number + 1, START),
          {
            ...arrival(recipient, number + 1, START),
            seq: number + 2,
            state: "delivered",
          },
        ];
      }).flat();

      const asked: string[] = [];

      const port: FeedPort<never, never> = {
        ...allInUse,
        ask: ({ recipient }) =>
          Effect.sync(() => {
            asked.push(recipient);

            return answer;
          }),
        page: (after, limit) => feedPage(feed, after, limit),
      };

      let now = START + OVERTAKEN_MS + late * minute;
      let notes = startNotes([]);

      const look = Effect.fn(function* look() {
        asked.length = 0;
        yield* TestClock.setTime(now);
        notes = yield* checkFeed(port, notes);
        now += minute;

        return [...asked];
      });

      expect(yield* look()).toHaveLength(Math.min(count, 20));

      if (count > 20) {
        expect(yield* look()).toHaveLength(
          Math.min(count - 20 + ASKED_AGAIN, 20)
        );
      }

      const seen = new Set<string>();

      for (let left = count; left > 0; left -= ASKED_AGAIN) {
        const questions = yield* look();

        expect(questions).toHaveLength(Math.min(count, ASKED_AGAIN));

        for (const name of questions) {
          seen.add(name);
        }
      }

      expect(seen.size).toBe(count);
    }),
  { arbitrary: { runs: 60 } }
);
