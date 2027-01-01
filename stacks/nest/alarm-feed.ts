import { Clock, Effect } from "effect";

import {
  FEED_OVERLAP,
  FEED_PAGE,
  goBack,
  judgeLetters,
  letterKey,
  mailboxesToAsk,
  overdueLetters,
  readEvents,
  settleRetired,
  sharedEvents,
  startOver,
} from "./alarm-letters.ts";
import type {
  Answer,
  FeedEventValue,
  FeedGapValue,
  FeedNotesValue,
  LetterValue,
} from "./alarm-letters.ts";

export const FEED_PAGES = 10;

export const FEED_BUDGET_MS = 5000;

const ASKED_LETTERS = 20;

type Bounds = Pick<FeedGapValue, "discardedThrough" | "high" | "oldest">;

interface Gap {
  readonly kind: "gap";
  readonly reason: FeedGapValue["reason"];
  readonly bounds: Bounds;
}

type WindowPage =
  | Gap
  | { readonly kind: "refused" }
  | { readonly kind: "legacy"; readonly events: readonly FeedEventValue[] }
  | {
      readonly kind: "page";
      readonly bounds: Bounds;
      readonly events: readonly FeedEventValue[];
    };

export interface FeedPort<E, R> {
  readonly ask: (letter: LetterValue) => Effect.Effect<Answer, never, R>;
  readonly page: (
    after: number | undefined,
    limit: number
  ) => Effect.Effect<WindowPage, E, R>;
  readonly retired: (
    mailboxes: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, boolean>, never, R>;
}

export const startNotes = (
  recent: readonly FeedEventValue[]
): FeedNotesValue => ({
  behind: true,
  checked: 0,
  doubt: false,
  full: {},
  known: [],
  letters: [],
  listed: false,
  older: [],
  recent,
  version: 1,
});

const checkpoint = (notes: FeedNotesValue) =>
  notes.recent.at(-1)?.seq ?? notes.floor ?? 0;

const extendsLoss = (last: FeedGapValue | undefined, after: number) =>
  last?.reason === "expired" &&
  (last.restart === undefined || after < last.restart.high);

const pause = (
  notes: FeedNotesValue,
  gap: Gap,
  now: number
): FeedNotesValue => {
  const prior = notes.gaps ?? [];
  const last = prior.at(-1);
  const after = checkpoint(notes);
  const { discardedThrough } = gap.bounds;

  if (gap.reason === "expired" && discardedThrough <= after) {
    return {
      ...notes,
      behind: true,
      checked: now,
      floor: after,
      older: notes.older.filter((event) => event.seq > discardedThrough),
      recent: notes.recent.filter((event) => event.seq > discardedThrough),
    };
  }

  const extending =
    gap.reason === "expired" && last !== undefined && extendsLoss(last, after);

  const previous = extending
    ? [
        ...(last.previous ?? []),
        ...(last.restart === undefined ? [] : [last.restart]),
      ]
    : [];

  const entry: FeedGapValue = {
    ...gap.bounds,
    after: extending ? last.after : after,
    at: extending ? last.at : now,
    id: extending ? last.id : `${now}-${prior.length + 1}`,
    reason: gap.reason,
    ...(previous.length > 0 ? { previous } : undefined),
  };

  return {
    ...notes,
    behind: true,
    checked: now,
    doubt: true,
    gaps: [...(extending ? prior.slice(0, -1) : prior), entry],
    version: 2,
  };
};

const problem = (notes: FeedNotesValue, now: number): FeedNotesValue => ({
  ...notes,
  checked: now,
  doubt: true,
  problem: "InvalidCursor",
});

const manualLegacy = Effect.fn("Alarm.manualLegacy")(function* manualLegacy<
  E,
  R,
>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue,
  last: FeedGapValue,
  now: number
) {
  const prior = (notes.gaps ?? []).slice(0, -1);
  const step = notes.recent.at(-1);

  const probe =
    step === undefined ? undefined : yield* port.page(step.seq - 1, 1);

  if (probe?.kind === "gap") {
    return pause(notes, probe, now);
  }

  const matched =
    step !== undefined &&
    probe?.kind === "legacy" &&
    sharedEvents([step], probe.events) === 1;

  const after = matched ? step.seq : 0;

  const entry = {
    after,
    at: now,
    high: after,
  };

  return {
    ...notes,
    behind: true,
    checked: now,
    doubt: false,
    floor: after,
    gaps: [...prior, { ...last, restart: entry }],
    older: [],
    recent: matched ? [step] : [],
  };
});

const restart = Effect.fn("Alarm.restartExpired")(function* restart<E, R>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue,
  last: FeedGapValue
) {
  const now = yield* Clock.currentTimeMillis;

  const prior = (notes.gaps ?? []).slice(0, -1);

  const starts = (notes.gaps ?? []).flatMap((g) =>
    g.reason === "expired"
      ? [...(g.previous ?? []), ...(g.restart ? [g.restart] : [])]
      : []
  );

  if (
    last.reason === "expired" &&
    starts.filter((s) => now - s.at < 3_600_000).length >= 3
  ) {
    return {
      ...notes,
      checked: now,
      doubt: true,
      gaps: [...prior, { ...last, waitUntil: now + 3_600_000 }],
    };
  }

  const page = yield* port.page(undefined, 1);

  if (page.kind === "gap") {
    return pause(notes, page, now);
  }

  if (page.kind === "refused") {
    return problem(notes, now);
  }

  if (page.kind === "legacy" && last.reason !== "expired") {
    return yield* manualLegacy(port, notes, last, now);
  }

  const { discardedThrough, high, oldest } =
    page.kind === "legacy" ? last : page.bounds;

  if (
    last.reason === "expired" &&
    (discardedThrough < last.discardedThrough ||
      high < last.high ||
      (discardedThrough === last.discardedThrough &&
        last.oldest !== undefined &&
        last.oldest !== oldest))
  ) {
    return pause(
      notes,
      {
        bounds: {
          discardedThrough,
          high,
          ...(oldest === undefined ? undefined : { oldest }),
        },
        kind: "gap",
        reason: "unknown",
      },
      now
    );
  }

  const { waitUntil: _wait, oldest: _oldest, ...record } = last;

  return {
    ...notes,
    behind: true,
    checked: now,
    doubt: false,
    floor: discardedThrough,
    gaps: [
      ...prior,
      {
        ...record,
        ...(oldest === undefined ? undefined : { oldest }),
        discardedThrough,
        high,
        restart: { after: discardedThrough, at: now, high },
      },
    ],
    older: [],
    recent: [],
  };
});

const resume = Effect.fn("Alarm.resumeTraffic")(function* resume<E, R>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue,
  last: FeedGapValue
) {
  const now = yield* Clock.currentTimeMillis;

  if (
    (last.reason !== "expired" && last.resume === undefined) ||
    (last.waitUntil ?? 0) > now
  ) {
    return { ...notes, checked: now, doubt: true };
  }

  return yield* restart(port, notes, last);
});

const legacyTail = Effect.fn("Alarm.legacyTail")(function* legacyTail<E, R>(
  port: FeedPort<E, R>
) {
  let low = 0;
  let high = 1;

  while (high <= Number.MAX_SAFE_INTEGER) {
    const result = yield* port.page(high, 1);

    if (result.kind === "gap") {
      return result;
    }

    if (result.kind === "refused") {
      break;
    }

    low = high;
    high *= 2;
  }

  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    const result = yield* port.page(middle, 1);

    if (result.kind === "gap") {
      return result;
    }

    if (result.kind === "refused") {
      high = middle;
    } else {
      low = middle;
    }
  }

  return low === 0
    ? ({ events: [], kind: "legacy" } as const)
    : yield* port.page(low - 1, 1);
});

const tailNotes = Effect.fn("Alarm.tailNotes")(function* tailNotes<E, R>(
  port: FeedPort<E, R>,
  prior?: FeedNotesValue
) {
  const notes = prior ?? startNotes([]);
  const first = yield* port.page(undefined, 1);

  let page = first;

  if (first.kind === "legacy") {
    page = yield* legacyTail(port);
  } else if (
    first.kind === "page" &&
    first.bounds.oldest !== undefined &&
    first.bounds.oldest !== first.bounds.high
  ) {
    page = yield* port.page(first.bounds.high - 1, 1);
  }

  const now = yield* Clock.currentTimeMillis;

  if (page.kind === "gap") {
    return pause(notes, page, now);
  }

  if (page.kind === "refused") {
    return problem(notes, now);
  }

  const next =
    prior === undefined
      ? startNotes(page.events)
      : startOver(notes, page.events, now);

  return page.kind === "legacy"
    ? next
    : { ...next, floor: page.bounds.discardedThrough };
});

const recover = Effect.fn("Alarm.recoverFeed")(function* recover<E, R>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue
) {
  const { recent, older } = notes;
  const now = yield* Clock.currentTimeMillis;
  const [head] = recent;

  if (head !== undefined) {
    const page = yield* port.page(head.seq - 1, recent.length);

    if (page.kind === "gap") {
      return pause(notes, page, now);
    }

    const match =
      page.kind === "refused"
        ? undefined
        : recent[sharedEvents(recent, page.events) - 1];

    if (match !== undefined) {
      return goBack(notes, match, now);
    }
  }

  let low = 0;
  let high = older.length;
  let match: FeedEventValue | undefined;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const event = older[middle];

    if (event === undefined) {
      break;
    }

    const page = yield* port.page(event.seq - 1, 1);

    if (page.kind === "gap") {
      if (
        page.reason !== "expired" ||
        page.bounds.discardedThrough > checkpoint(notes)
      ) {
        return pause(notes, page, now);
      }

      low = middle + 1;
    } else if (
      page.kind !== "refused" &&
      sharedEvents([event], page.events) === 1
    ) {
      match = event;
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return match === undefined
    ? yield* tailNotes(port, notes)
    : goBack(notes, match, now);
});

const readOn = Effect.fn("Alarm.readOn")(function* readOn<E, R>(
  port: FeedPort<E, R>,
  start: FeedNotesValue,
  pages = FEED_PAGES
) {
  const began = yield* Clock.currentTimeMillis;
  let notes = start;

  for (let count = 0; count < pages; count += 1) {
    const known = notes.recent.slice(-FEED_OVERLAP);
    const from = known[0] === undefined ? checkpoint(notes) : known[0].seq - 1;
    const page = yield* port.page(from, FEED_PAGE);
    const now = yield* Clock.currentTimeMillis;

    if (page.kind === "gap") {
      return pause(notes, page, now);
    }

    if (page.kind === "refused") {
      return problem(notes, now);
    }

    if (sharedEvents(known, page.events) < known.length) {
      return { ...notes, doubt: true };
    }

    notes = {
      ...readEvents(notes, page.events.slice(known.length), now),
      behind:
        page.kind === "legacy"
          ? page.events.length === FEED_PAGE
          : (page.events.at(-1)?.seq ?? from) < page.bounds.high,
    };

    if (!notes.behind || now - began >= FEED_BUDGET_MS) {
      return notes;
    }
  }

  return notes;
});

export const readRestartPage = <E, R>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue
) => readOn(port, notes, 1);

const scan = Effect.fn("Alarm.scan")(function* scan<E, R>(
  port: FeedPort<E, R>,
  prior: FeedNotesValue
) {
  const { problem: _problem, ...base } = prior;
  const last = base.gaps?.at(-1);

  if (last !== undefined && last.restart === undefined) {
    return yield* resume(port, base, last);
  }

  const read = yield* readOn(port, { ...base, doubt: false });

  return prior.doubt && read.doubt && read.gaps === base.gaps
    ? yield* recover(port, base)
    : read;
});

export const checkFeed = Effect.fn("Alarm.checkFeed")(function* checkFeed<E, R>(
  port: FeedPort<E, R>,
  saved?: FeedNotesValue
) {
  const fresh = saved === undefined || saved.initial === true;
  const prior = fresh ? yield* tailNotes(port) : saved;

  if (fresh && prior.problem !== undefined) {
    return { ...prior, initial: true as const };
  }

  if (fresh && prior.gaps !== undefined) {
    return prior;
  }

  const notes = yield* scan(port, prior);

  if (
    notes.gaps !== prior.gaps ||
    (notes.gaps?.at(-1)?.restart === undefined && notes.gaps !== undefined) ||
    notes.problem !== undefined
  ) {
    return notes;
  }

  const letters = overdueLetters(notes, yield* Clock.currentTimeMillis).slice(
    0,
    ASKED_LETTERS
  );

  const answers = yield* Effect.forEach(
    letters,
    (letter) =>
      port
        .ask(letter)
        .pipe(Effect.map((answer) => [letterKey(letter), answer] as const)),
    { concurrency: 4 }
  );

  const judged = judgeLetters(
    notes,
    new Map(answers),
    yield* Clock.currentTimeMillis
  );

  const { mailboxes, turn } = mailboxesToAsk(judged);

  return settleRetired(
    prior,
    { ...judged, turn },
    mailboxes.length === 0 ? new Map() : yield* port.retired(mailboxes)
  );
});
