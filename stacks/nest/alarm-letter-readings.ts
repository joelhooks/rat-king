import { DateTime, Schema } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";
import { DAY_MS, Letter, Loss, Verdict } from "./alarm-letters.ts";
import type { FeedNotesValue, LetterValue } from "./alarm-letters.ts";

export const HELD_MAIL_MS = 600_000;

const NAMED_LETTERS = 5;

const NAMED_MAILBOXES = 5;

const DIGEST_LETTERS = 20;

const OpenLetter = Schema.Struct({
  at: Schema.Finite,
  id: Schema.String,
  judged: Schema.Finite,
  mailbox: Letter.fields.mailbox,
  recipient: Schema.String,
  retired: Schema.optionalKey(Schema.Literal(true)),
  sender: Schema.String,
  verdict: Verdict,
});

type OpenLetterValue = typeof OpenLetter.Type;

const WaitingLetter = Schema.Struct({
  at: Schema.Finite,
  id: Schema.String,
  recipient: Schema.String,
  sender: Schema.String,
});

export type WaitingLetterValue = typeof WaitingLetter.Type;

export const FeedFact = Schema.Struct({
  behind: Schema.Boolean,
  doubt: Schema.Boolean,
  full: Schema.Array(Schema.String),
  letters: Schema.Array(OpenLetter),
  loss: Schema.optionalKey(Loss),
  raised: Schema.optionalKey(Schema.Finite),
  waiting: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ newest: WaitingLetter, oldest: WaitingLetter })
    )
  ),
});

export type FeedFactValue = typeof FeedFact.Type;

const waitingLetters = (
  { checked, letters }: Pick<FeedNotesValue, "checked" | "letters">,
  nameOf: (did: string) => string
): NonNullable<FeedFactValue["waiting"]> => {
  const boxes = new Map<
    string,
    { newest: WaitingLetterValue; oldest: WaitingLetterValue }
  >();

  const due = letters
    .filter(
      ({ at, overtaken }) =>
        overtaken === undefined && checked - at >= HELD_MAIL_MS
    )
    .toSorted((left, right) => left.number - right.number);

  for (const { at, id, recipient, sender } of due) {
    const letter = { at, id, recipient, sender };
    const name = nameOf(recipient);

    boxes.set(name, {
      newest: letter,
      oldest: boxes.get(name)?.oldest ?? letter,
    });
  }

  return Object.fromEntries(boxes);
};

const startOf = ({ judged = 0, warned = judged }: LetterValue) => warned;

export const feedFact = (
  notes: FeedNotesValue,
  names: ReadonlyMap<string, string>
): FeedFactValue => {
  const { behind, doubt, full, letters, loss, raised, retired = {} } = notes;
  const nameOf = (did: string) => names.get(did) ?? did;

  return {
    behind,
    doubt,
    full: Object.keys(full).map(nameOf),
    letters: letters
      .toSorted((left, right) => startOf(right) - startOf(left))
      .flatMap(({ at, id, judged, mailbox, recipient, sender, verdict }) =>
        judged === undefined || verdict === undefined
          ? []
          : [
              {
                at,
                id,
                judged,
                mailbox,
                recipient: nameOf(recipient),
                ...(retired[recipient] === undefined
                  ? undefined
                  : { retired: true as const }),
                sender: nameOf(sender),
                verdict,
              },
            ]
      ),
    ...(loss === undefined ? undefined : { loss }),
    ...(raised === undefined ? undefined : { raised }),
    waiting: waitingLetters(notes, nameOf),
  };
};

const checks = {
  missing: ", no longer in the mailbox and never recorded as read",
  skipped: "",
  unchecked: ", mailbox could not be asked",
};

const causes = {
  known:
    "The store may have lost events, the reader may not be able to open the letter, or the name may have moved to a new host",
  new: "The mailbox had never read a letter before this one arrived",
  unsure: "No list of older mailboxes, so the name may be new",
};

const describeLetter = ({ at, id, sender, verdict }: OpenLetterValue) =>
  `${id} from ${sender} at ${DateTime.formatIso(DateTime.makeUnsafe(at))}${checks[verdict]}`;

const more = (count: number, limit: number) =>
  count > limit ? [`${count - limit} more`] : [];

const describeMailbox = (
  mailbox: string,
  letters: readonly OpenLetterValue[]
) => {
  const own = letters.filter(({ recipient }) => recipient === mailbox);
  const kinds = [...new Set(own.map((letter) => letter.mailbox))];

  return `${mailbox}: ${[
    ...own.slice(0, NAMED_LETTERS).map(describeLetter),
    ...more(own.length, NAMED_LETTERS),
  ].join(", ")}. ${kinds.map((kind) => causes[kind]).join(". ")}`;
};

const describeLetters = (letters: readonly OpenLetterValue[]) => {
  const mailboxes = [...new Set(letters.map(({ recipient }) => recipient))];

  return [
    `${letters.length} waiting although a later letter in the same mailbox was read`,
    ...mailboxes
      .slice(0, NAMED_MAILBOXES)
      .map((mailbox) => describeMailbox(mailbox, letters)),
    ...more(mailboxes.length, NAMED_MAILBOXES).map(
      (rest) => `${rest} mailboxes, listed in the digest`
    ),
    "Ask each sender to send the letter again",
  ].join(". ");
};

const lettersReading = ({
  behind,
  doubt,
  letters: open,
  raised,
}: FeedFactValue): AlarmReadingValue => {
  if (behind || doubt) {
    return { status: "unknown" };
  }

  const letters = open.filter(({ retired }) => retired !== true);

  return letters.length === 0
    ? { status: "ok" }
    : {
        attempt: String(raised),
        evidence: describeLetters(letters),
        severity: "warn",
        status: "firing",
      };
};

const lossReading = (
  { doubt, loss }: FeedFactValue,
  now: number
): AlarmReadingValue => {
  if (doubt) {
    return { status: "unknown" };
  }

  return loss === undefined || now - loss.at >= DAY_MS
    ? { status: "ok" }
    : {
        attempt: String(loss.at),
        evidence: `The mail store no longer has the newest events this alarm had read. Moving or restoring the store on purpose looks the same. ${
          loss.blind
            ? "No earlier event matched either, so letters from before the loss were not checked again"
            : "The alarm reads on from the last event that still matches"
        }`,
        severity: "warn",
        status: "firing",
      };
};

export const feedReadings = (
  fact: FeedFactValue | null | undefined,
  now: number
): Record<"letters.skipped" | "store.rewound", AlarmReadingValue> =>
  fact === undefined || fact === null
    ? {
        "letters.skipped": { status: "unknown" },
        "store.rewound": { status: "unknown" },
      }
    : {
        "letters.skipped": lettersReading(fact),
        "store.rewound": lossReading(fact, now),
      };

const ageOf = (ms: number) => {
  const hours = Math.max(0, Math.floor(ms / 3_600_000));

  return hours < 48 ? `${hours} h old` : `${Math.floor(hours / 24)} days old`;
};

export const feedLines = (fact: FeedFactValue | null, now: number) => {
  if (fact === null) {
    return ["letter check has no result from the last 15 minutes"];
  }

  const { behind, doubt, full } = fact;
  const letters = fact.letters.filter(({ retired }) => retired !== true);
  const left = fact.letters.filter(({ retired }) => retired === true);

  return [
    ...(behind || doubt
      ? [
          "letter check is still catching up, so passed-over letters may be missing here",
        ]
      : []),
    ...(full.length === 0
      ? []
      : [
          `letter check keeps only the newest waiting letters of ${full.join(", ")}`,
        ]),
    ...letters
      .slice(0, DIGEST_LETTERS)
      .map(
        (letter) =>
          `passed-over letter in ${letter.recipient}: ${describeLetter(letter)}`
      ),
    ...more(letters.length, DIGEST_LETTERS).map(
      (rest) => `${rest} passed-over letters`
    ),
    ...left
      .slice(0, DIGEST_LETTERS)
      .map(
        (letter) =>
          `passed-over letter in the retired mailbox ${letter.recipient}, ${ageOf(now - letter.at)}: ${describeLetter(letter)}`
      ),
    ...more(left.length, DIGEST_LETTERS).map(
      (rest) => `${rest} passed-over letters in retired mailboxes`
    ),
  ];
};
