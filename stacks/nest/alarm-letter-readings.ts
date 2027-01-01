import { DateTime, Schema } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";
import { DAY_MS, FeedGap, Letter, Loss, Verdict } from "./alarm-letters.ts";
import type {
  FeedGapValue,
  FeedNotesValue,
  LetterValue,
} from "./alarm-letters.ts";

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
  gaps: Schema.optionalKey(Schema.Array(FeedGap)),
  incomplete: Schema.optionalKey(Schema.Boolean),
  letters: Schema.Array(OpenLetter),
  loss: Schema.optionalKey(Loss),
  problem: Schema.optionalKey(Schema.String),
  raised: Schema.optionalKey(Schema.Finite),
  recovering: Schema.optionalKey(Schema.String),
  waiting: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ newest: WaitingLetter, oldest: WaitingLetter })
    )
  ),
});

export type FeedFactValue = typeof FeedFact.Type;

const waitingLetters = ({
  checked,
  letters,
}: Pick<FeedNotesValue, "checked" | "letters">): NonNullable<
  FeedFactValue["waiting"]
> => {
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

    boxes.set(recipient, {
      newest: letter,
      oldest: boxes.get(recipient)?.oldest ?? letter,
    });
  }

  return Object.fromEntries(boxes);
};

const startOf = ({ judged = 0, warned = judged }: LetterValue) => warned;

export const recoveryStatus = (notes: FeedNotesValue) => {
  const last = notes.gaps?.at(-1);
  const cursor = notes.recent.at(-1)?.seq ?? notes.floor ?? 0;

  return last?.reason === "expired" &&
    (last.restart === undefined || cursor < last.restart.high)
    ? { recovering: last.id }
    : {};
};

export const feedFact = (
  notes: FeedNotesValue,
  names: ReadonlyMap<string, string>
): FeedFactValue => {
  const { behind, doubt, full, letters, loss, raised, retired = {} } = notes;
  const nameOf = (did: string) => names.get(did) ?? did;

  return {
    ...recoveryStatus(notes),
    behind,
    doubt,
    full: Object.keys(full).map(nameOf),
    ...(notes.gaps === undefined ? undefined : { gaps: notes.gaps }),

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
    waiting: waitingLetters(notes),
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

export const trafficEvidence = (gap: FeedGapValue) => {
  const when = DateTime.formatIso(DateTime.makeUnsafe(gap.at));
  const missing = `Traffic didn't see steps ${gap.after + 1} to ${gap.discardedThrough}`;

  const detail = {
    expired: missing,
    generation: `Traffic reader stopped at ${gap.after}: generation gap`,
    unknown: `Traffic reader stopped at ${gap.after}: unknown gap`,
  }[gap.reason];

  const { restart } = gap;

  if (gap.reason !== "expired" && restart !== undefined) {
    return `Traffic ${gap.reason} stop at ${gap.after}, restarted after ${restart.after}. Recorded ${when}, gap ${gap.id}`;
  }

  return `${detail}. Recorded ${when}, gap ${gap.id}`;
};

const noReading = ["letter check has no result from the last 15 minutes"];

const problemLines = (problem: string | undefined) => {
  if (problem === "No fresh reading") {
    return noReading;
  }

  return problem === undefined ? [] : [`Traffic check: ${problem}`];
};

export const feedLines = (fact: FeedFactValue | null, now: number) => {
  if (fact === null) {
    return noReading;
  }

  const { behind, doubt, full } = fact;

  const letters = fact.letters.filter(({ retired }) => retired !== true);
  const left = fact.letters.filter(({ retired }) => retired === true);

  return [
    ...(fact.gaps ?? []).map(trafficEvidence),
    ...(fact.incomplete === true
      ? [
          "During a Traffic gap, readers without both waiting times from the server may not be checked.",
        ]
      : []),
    ...problemLines(fact.problem),
    ...((behind || doubt) &&
    fact.problem !== "No fresh reading" &&
    fact.problem?.startsWith("stopped") !== true &&
    fact.problem?.startsWith("restart paused") !== true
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
