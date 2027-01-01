import { Schema } from "effect";

export const OVERTAKEN_MS = 600_000;

export const KEEP_LETTER_MS = 604_800_000;

export const MAILBOX_LETTERS = 200;

export const ALL_LETTERS = 5000;

export const FEED_PAGE = 100;

export const FEED_OVERLAP = 20;

const TRAIL_HOURS = 48;

const HOUR_MS = 3_600_000;

export const DAY_MS = 86_400_000;

export const ASKED_MAILBOXES = 20;

export const RETIRED_MS = 900_000;

export const ASKED_AGAIN = 4;

const MINUTE_MS = 60_000;

export const FeedEvent = Schema.Struct({
  at: Schema.Finite,
  id: Schema.String,
  number: Schema.Int,
  recipient: Schema.String,
  sender: Schema.String,
  seq: Schema.Int,
  state: Schema.String,
});

export type FeedEventValue = typeof FeedEvent.Type;

export const Verdict = Schema.Literals(["missing", "skipped", "unchecked"]);

export const Letter = Schema.Struct({
  at: Schema.Finite,
  historical: Schema.optionalKey(Schema.Literal(true)),
  id: Schema.String,
  judged: Schema.optionalKey(Schema.Finite),
  mailbox: Schema.Literals(["known", "new", "unsure"]),
  number: Schema.Int,
  overtaken: Schema.optionalKey(Schema.Finite),
  recipient: Schema.String,
  seen: Schema.optionalKey(Schema.Boolean),
  sender: Schema.String,
  verdict: Schema.optionalKey(Verdict),
  warned: Schema.optionalKey(Schema.Finite),
});

export type LetterValue = typeof Letter.Type;

export const Loss = Schema.Struct({ at: Schema.Finite, blind: Schema.Boolean });

const Restart = Schema.Struct({
  after: Schema.Int,
  at: Schema.Int,
  high: Schema.Int,
});

export const Resume = Schema.Struct({
  at: Schema.Int,
  by: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
});

export const FeedGap = Schema.Struct({
  after: Schema.Int,
  at: Schema.Int,
  discardedThrough: Schema.Int,
  high: Schema.Int,
  id: Schema.NonEmptyString.check(Schema.isPattern(/^\d+-\d+$/u)),
  oldest: Schema.optionalKey(Schema.Int),
  previous: Schema.optionalKey(Schema.Array(Restart)),
  reason: Schema.Literals(["expired", "generation", "unknown"]),
  restart: Schema.optionalKey(Restart),
  resume: Schema.optionalKey(Resume),
  waitUntil: Schema.optionalKey(Schema.Int),
});

export type FeedGapValue = typeof FeedGap.Type;

export const FeedNotes = Schema.Struct({
  asked: Schema.optionalKey(Schema.String),
  behind: Schema.Boolean,
  checked: Schema.Finite,
  doubt: Schema.Boolean,
  floor: Schema.optionalKey(Schema.Int),
  full: Schema.Record(Schema.String, Schema.Finite),
  gaps: Schema.optionalKey(Schema.Array(FeedGap)),
  initial: Schema.optionalKey(Schema.Literal(true)),
  known: Schema.Array(Schema.String),
  letters: Schema.Array(Letter),
  listed: Schema.Boolean,
  loss: Schema.optionalKey(Loss),
  older: Schema.Array(FeedEvent),
  problem: Schema.optionalKey(Schema.Literal("InvalidCursor")),
  raised: Schema.optionalKey(Schema.Finite),
  recent: Schema.Array(FeedEvent),
  retired: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  turn: Schema.optionalKey(Schema.String),
  version: Schema.Literals([1, 2]),
}).check(
  Schema.makeFilter(({ version, gaps, initial }) =>
    version === 1
      ? gaps === undefined
      : initial === undefined && gaps !== undefined && gaps.length > 0
  )
);

export type FeedNotesValue = typeof FeedNotes.Type;

export type Answer = "listed" | "missing" | "settled" | "unknown" | "waiting";

export const letterKey = ({
  id,
  recipient,
  sender,
}: Pick<LetterValue, "id" | "recipient" | "sender">) =>
  JSON.stringify([recipient, sender, id]);

const sameEvent = Schema.toEquivalence(FeedEvent);

export const sharedEvents = (
  known: readonly FeedEventValue[],
  page: readonly FeedEventValue[]
) => {
  const parted = known.findIndex((event, index) => {
    const other = page[index];

    return other === undefined || !sameEvent(event, other);
  });

  return parted === -1 ? known.length : parted;
};

const keepTrail = (
  { older, recent }: Pick<FeedNotesValue, "older" | "recent">,
  events: readonly FeedEventValue[]
): Pick<FeedNotesValue, "older" | "recent"> => {
  const all = [...recent, ...events];
  const hours = new Map<number, FeedEventValue>();

  for (const event of [...older, ...all.slice(0, -FEED_PAGE)]) {
    const hour = Math.floor(event.at / HOUR_MS);

    if (!hours.has(hour)) {
      hours.set(hour, event);
    }
  }

  return {
    older: [...hours.values()].slice(-TRAIL_HOURS),
    recent: all.slice(-FEED_PAGE),
  };
};

const byAge = (left: LetterValue, right: LetterValue) => left.at - right.at;

const newest = (letters: readonly LetterValue[], limit: number) => {
  const sorted = letters.toSorted(byAge);
  const over = Math.max(0, sorted.length - limit);

  return { dropped: sorted.slice(0, over), kept: sorted.slice(over) };
};

const limitLetters = (
  boxes: readonly (readonly LetterValue[])[],
  full: FeedNotesValue["full"],
  now: number
) => {
  const recent = (at: number) => now - at < KEEP_LETTER_MS;

  const limited = boxes.map((letters) =>
    newest(
      letters.filter(({ at }) => recent(at)),
      MAILBOX_LETTERS
    )
  );

  const all = newest(
    limited.flatMap(({ kept }) => kept),
    ALL_LETTERS
  );

  const dropped = [...limited.flatMap((box) => box.dropped), ...all.dropped];

  return {
    full: {
      ...Object.fromEntries(
        Object.entries(full).filter(([, at]) => recent(at))
      ),
      ...Object.fromEntries(dropped.map(({ recipient }) => [recipient, now])),
    },
    letters: all.kept,
  };
};

const mailboxOf = (
  { listed }: FeedNotesValue,
  known: ReadonlySet<string>,
  recipient: string
) => {
  if (known.has(recipient)) {
    return "known";
  }

  return listed ? "new" : "unsure";
};

export const readEvents = (
  notes: FeedNotesValue,
  events: readonly FeedEventValue[],
  now: number
): FeedNotesValue => {
  const known = new Set(notes.known);
  const boxes = new Map<string, Map<string, LetterValue>>();

  const boxOf = (recipient: string) => {
    const box = boxes.get(recipient) ?? new Map<string, LetterValue>();
    boxes.set(recipient, box);

    return box;
  };

  for (const letter of notes.letters) {
    boxOf(letter.recipient).set(letterKey(letter), letter);
  }

  for (const event of events) {
    const { at, id, number, recipient, sender, state } = event;
    const box = boxOf(recipient);
    const key = letterKey(event);
    const letter = box.get(key);

    const historical = event.seq <= (notes.gaps?.at(-1)?.restart?.high ?? 0);

    if (state === "accepted" && letter?.number !== number) {
      box.set(key, {
        at,
        id,
        ...(historical ? { historical: true as const } : undefined),
        mailbox: mailboxOf(notes, known, recipient),
        number,
        recipient,
        sender,
      });
    }

    if (state === "delivered") {
      known.add(recipient);

      for (const [other, waiting] of box) {
        if (
          !historical &&
          waiting.historical !== true &&
          letter !== undefined &&
          waiting.number < letter.number
        ) {
          box.set(other, { ...waiting, overtaken: waiting.overtaken ?? at });
        }
      }
    }

    if (state !== "accepted" && state !== "queued") {
      box.delete(key);
    }
  }

  return {
    ...notes,
    ...limitLetters(
      [...boxes.values()].map((box) => [...box.values()]),
      notes.full,
      now
    ),
    known: [...known],
    ...keepTrail(notes, events),
  };
};

export const goBack = (
  notes: FeedNotesValue,
  match: FeedEventValue,
  now: number
): FeedNotesValue => {
  const kept = notes.recent.filter(({ seq }) => seq <= match.seq);

  return {
    ...notes,
    behind: true,
    doubt: false,
    floor: 0,
    loss: { at: now, blind: false },
    older: notes.older.filter(({ seq }) => seq < match.seq),
    recent: kept.length === 0 ? [match] : kept,
  };
};

export const startOver = (
  notes: FeedNotesValue,
  end: readonly FeedEventValue[],
  now: number
): FeedNotesValue => ({
  ...notes,
  behind: true,
  doubt: false,
  floor: 0,
  loss: { at: now, blind: true },
  older: [],
  recent: end,
});

const isNew = ({ seen, verdict }: LetterValue) =>
  verdict === undefined && seen !== true;

export const overdueLetters = (
  { behind, doubt, letters }: FeedNotesValue,
  now: number
) => {
  const due = letters.filter(
    ({ overtaken }) =>
      overtaken !== undefined && now - overtaken >= OVERTAKEN_MS
  );

  const open = due.filter((letter) => !isNew(letter));
  const turn = Math.floor(now / MINUTE_MS) * ASKED_AGAIN;
  const from = turn % Math.max(open.length, 1);

  return behind || doubt
    ? []
    : [
        ...due.filter(isNew),
        ...[...open.slice(from), ...open.slice(0, from)].slice(0, ASKED_AGAIN),
      ];
};

const verdictOf = (
  letter: LetterValue,
  answer: Answer,
  now: number
): readonly LetterValue[] => {
  if (answer === "settled") {
    return [];
  }

  if (
    answer === "unknown" &&
    (letter.seen !== undefined || letter.verdict !== undefined)
  ) {
    return [letter.seen === false ? { ...letter, seen: true } : letter];
  }

  if (answer === "listed") {
    const { judged: _judged, verdict: _verdict, ...silent } = letter;

    return [{ ...silent, seen: true }];
  }

  const verdicts = {
    missing: "missing",
    unknown: "unchecked",
    waiting: "skipped",
  } as const;

  return [
    { ...letter, judged: letter.judged ?? now, verdict: verdicts[answer] },
  ];
};

export const judgeLetters = (
  notes: FeedNotesValue,
  answers: ReadonlyMap<string, Answer>,
  now: number
): FeedNotesValue => {
  const unlisted = new Set(
    notes.letters.flatMap((letter) => {
      const answer = answers.get(letterKey(letter));

      return letter.seen === true &&
        letter.verdict === undefined &&
        (answer === "waiting" || answer === "missing")
        ? [letter.recipient]
        : [];
    })
  );

  const letters = notes.letters.flatMap((letter) => {
    const answer = answers.get(letterKey(letter));

    if (answer !== undefined) {
      return verdictOf(letter, answer, now);
    }

    return letter.seen === true && unlisted.has(letter.recipient)
      ? [{ ...letter, seen: false }]
      : [letter];
  });

  return { ...notes, checked: now, letters };
};

const isOpen = ({ judged, verdict }: LetterValue) =>
  judged !== undefined && verdict !== undefined;

const takeTurns = (names: readonly string[], last: string) => {
  const sorted = names.toSorted();

  return [
    ...sorted.filter((name) => name > last),
    ...sorted.filter((name) => name <= last),
  ];
};

export const mailboxesToAsk = ({
  checked,
  letters,
  turn = "",
}: FeedNotesValue) => {
  const open = letters.filter(isOpen);

  const found = new Set(
    open.flatMap(({ judged, recipient }) =>
      judged === checked ? [recipient] : []
    )
  );

  const others = new Set(
    open.flatMap(({ recipient }) => (found.has(recipient) ? [] : [recipient]))
  );

  const first = [...found].slice(0, ASKED_MAILBOXES);

  const inTurn = takeTurns([...others], turn).slice(
    0,
    ASKED_MAILBOXES - first.length
  );

  return { mailboxes: [...first, ...inTurn], turn: inTurn.at(-1) ?? turn };
};

const warningLetters = ({ letters, retired = {} }: FeedNotesValue) =>
  letters.filter(
    (letter) => isOpen(letter) && retired[letter.recipient] === undefined
  );

const warningKey = (letter: LetterValue) =>
  JSON.stringify([letterKey(letter), letter.judged]);

export const settleRetired = (
  prior: FeedNotesValue,
  notes: FeedNotesValue,
  answers: ReadonlyMap<string, boolean>
): FeedNotesValue => {
  const { checked, retired = {} } = notes;

  const saidAt = (mailbox: string) =>
    answers.get(mailbox) === true ? checked : retired[mailbox];

  const next = {
    ...notes,
    retired: Object.fromEntries(
      notes.letters.filter(isOpen).flatMap(({ recipient }) => {
        const at = saidAt(recipient);

        return answers.get(recipient) === false ||
          at === undefined ||
          checked - at >= RETIRED_MS
          ? []
          : [[recipient, at] as const];
      })
    ),
  };

  const before = new Set(warningLetters(prior).map(warningKey));

  const started = new Set(
    warningLetters(next).filter((letter) => !before.has(warningKey(letter)))
  );

  return started.size === 0
    ? next
    : {
        ...next,
        letters: next.letters.map((letter) =>
          started.has(letter) ? { ...letter, warned: checked } : letter
        ),
        raised: checked,
      };
};

export const waitingMailboxes = (
  { asked = "", behind, doubt, letters }: FeedNotesValue,
  now: number
) => {
  const names = [
    ...new Set(
      letters
        .filter(
          (letter) =>
            isNew(letter) &&
            now - letter.at >= OVERTAKEN_MS &&
            now - letter.at < DAY_MS
        )
        .map(({ recipient }) => recipient)
    ),
  ];

  return behind || doubt
    ? []
    : takeTurns(names, asked).slice(0, ASKED_MAILBOXES);
};
