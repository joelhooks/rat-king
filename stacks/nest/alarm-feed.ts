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
  FeedNotesValue,
  LetterValue,
} from "./alarm-letters.ts";

export const FEED_PAGES = 10;

export const FEED_BUDGET_MS = 5000;

const ASKED_LETTERS = 20;

export type FeedPage = readonly FeedEventValue[] | "refused";

export interface FeedPort<E, R> {
  readonly ask: (letter: LetterValue) => Effect.Effect<Answer, never, R>;
  readonly page: (
    after: number,
    limit: number
  ) => Effect.Effect<FeedPage, E, R>;
  readonly retired: (
    mailboxes: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, boolean>, never, R>;
}

const readFrom = <E, R>(
  port: FeedPort<E, R>,
  known: readonly FeedEventValue[],
  limit: number
) =>
  port
    .page((known[0]?.seq ?? 1) - 1, limit)
    .pipe(Effect.map((page) => (page === "refused" ? [] : page)));

const newestMatch = Effect.fn("Alarm.newestMatch")(function* newestMatch<E, R>(
  port: FeedPort<E, R>,
  { older, recent }: FeedNotesValue
) {
  const shared = sharedEvents(
    recent,
    yield* readFrom(port, recent, recent.length)
  );

  let low = 0;
  let high = shared > 0 ? 0 : older.length;
  let match = recent[shared - 1];

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const event = older[middle];

    if (
      event !== undefined &&
      sharedEvents([event], yield* readFrom(port, [event], 1)) === 1
    ) {
      match = event;
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return match;
});

export const feedEnd = Effect.fn("Alarm.feedEnd")(function* feedEnd<E, R>(
  port: FeedPort<E, R>
) {
  let low = 0;
  let high = 1;

  while ((yield* port.page(high, 1)) !== "refused") {
    low = high;
    high *= 2;
  }

  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);

    if ((yield* port.page(middle, 1)) === "refused") {
      high = middle;
    } else {
      low = middle;
    }
  }

  const page = low === 0 ? [] : yield* port.page(low - 1, 1);

  return page === "refused" ? [] : page;
});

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

const recover = Effect.fn("Alarm.recoverFeed")(function* recover<E, R>(
  port: FeedPort<E, R>,
  notes: FeedNotesValue
) {
  const match = yield* newestMatch(port, notes);
  const now = yield* Clock.currentTimeMillis;

  return match === undefined
    ? startOver(notes, yield* feedEnd(port), now)
    : goBack(notes, match, now);
});

const readOn = Effect.fn("Alarm.readOn")(function* readOn<E, R>(
  port: FeedPort<E, R>,
  start: FeedNotesValue
) {
  const began = yield* Clock.currentTimeMillis;
  let notes = start;

  for (let count = 0; count < FEED_PAGES; count += 1) {
    const known = notes.recent.slice(-FEED_OVERLAP);
    const page = yield* readFrom(port, known, FEED_PAGE);
    const now = yield* Clock.currentTimeMillis;

    if (sharedEvents(known, page) < known.length) {
      return { ...notes, doubt: true };
    }

    notes = {
      ...readEvents(notes, page.slice(known.length), now),
      behind: page.length === FEED_PAGE,
    };

    if (!notes.behind || now - began >= FEED_BUDGET_MS) {
      return notes;
    }
  }

  return notes;
});

export const checkFeed = Effect.fn("Alarm.checkFeed")(function* checkFeed<E, R>(
  port: FeedPort<E, R>,
  prior: FeedNotesValue
) {
  const read = yield* readOn(port, { ...prior, doubt: false });
  const notes = prior.doubt && read.doubt ? yield* recover(port, prior) : read;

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
