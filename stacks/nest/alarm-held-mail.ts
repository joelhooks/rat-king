import { Console, DateTime, Effect, Schema, Struct } from "effect";

import { HELD_MAIL_MS } from "./alarm-letter-readings.ts";
import { readerRecovering } from "./alarm-reader-windows.ts";
import type { ReaderWindowFacts } from "./alarm-reader-windows.ts";
import type { AlarmFacts, ReaderSightingValue } from "./alarm-sources.ts";

const UNNAMED_SESSION = /^pi-[0-9a-f-]+$/u;

const HeldLetters = Schema.Struct({
  newest: Schema.Finite,
  oldest: Schema.Finite,
});

export type HeldLettersValue = typeof HeldLetters.Type;

export const HeldReaders = Schema.Array(
  Schema.Struct({
    due: Schema.optionalKey(Schema.Finite),
    letters: Schema.optionalKey(Schema.NullOr(HeldLetters)),
    name: Schema.String,
    seen: Schema.Finite,
    session: Schema.String,
    since: Schema.Finite,
    told: Schema.optionalKey(Schema.Finite),
  })
);

export type HeldReadersValue = typeof HeldReaders.Type;

export type HeldMailFacts = Pick<
  typeof AlarmFacts.Type,
  "heldReaders" | "mailboxFeed" | "readers" | "readersHeldMail" | "wakes"
> &
  ReaderWindowFacts;

export const isNamedReader = ({
  name,
  owner,
}: Pick<ReaderSightingValue, "name" | "owner">) =>
  owner !== null || !UNNAMED_SESSION.test(name);

export const leasedHealth = (
  { name, session }: Pick<ReaderSightingValue, "name" | "session">,
  { wakes }: Pick<HeldMailFacts, "wakes">,
  now: number
) =>
  (wakes ?? []).find(
    ({ health, name: mailbox }) =>
      mailbox === name &&
      session !== undefined &&
      health?.lease?.holder === session &&
      health.lease.expiresAt > now
  )?.health;

const isUnlisted = ({ wakes }: Pick<HeldMailFacts, "wakes">, mailbox: string) =>
  (wakes ?? []).some(
    ({ name, unlisted }) => name === mailbox && unlisted === true
  );

const holderOf = (facts: HeldMailFacts, name: string, now: number) =>
  (facts.readers?.seen ?? []).find(
    (reader) =>
      reader.name === name &&
      isNamedReader(reader) &&
      (leasedHealth(reader, facts, now) !== undefined ||
        (reader.heldSince !== undefined && isUnlisted(facts, name)))
  );

const rememberedAs = (
  known: HeldReadersValue[number] | undefined,
  holder: string | undefined,
  now: number
) => {
  const taken = holder !== undefined && holder !== known?.session;

  return known === undefined || taken || now - known.seen >= HELD_MAIL_MS
    ? undefined
    : known;
};

const sightHolder = (
  reader: ReaderSightingValue | undefined,
  known: HeldReadersValue[number] | undefined,
  now: number
) => {
  if (reader?.session === undefined) {
    return known;
  }

  return {
    ...known,
    name: reader.name,
    seen: now,
    session: reader.session,
    since: Math.min(known?.since ?? now, reader.heldSince ?? now),
  };
};

export const waitingPair = (health: ReturnType<typeof leasedHealth>) => {
  const oldest = health?.waitingSince;
  const newest = health?.newestWaitingAt;

  if (oldest === null && newest === null) {
    return null;
  }

  return oldest === undefined ||
    newest === undefined ||
    oldest === null ||
    newest === null
    ? undefined
    : { newest, oldest };
};

const confirmation = (sighted: HeldReadersValue[number], paired: boolean) =>
  (paired ? sighted.letters?.oldest : sighted.letters?.newest) ?? sighted.due;

const trackHeldReader = (
  known: HeldReadersValue[number] | undefined,
  name: string,
  facts: HeldMailFacts,
  now: number
): HeldReadersValue => {
  const health = (facts.wakes ?? []).find((item) => item.name === name)?.health;
  const waiting = waitingPair(health);

  const oldest = waiting?.oldest ?? health?.oldestUndeliveredAt;

  const reader = holderOf(facts, name, now);

  const sighted = sightHolder(
    reader,
    rememberedAs(known, health?.lease?.holder ?? reader?.session, now),
    now
  );

  if (
    sighted === undefined ||
    waiting === null ||
    (health && oldest === undefined)
  ) {
    return [];
  }

  const waited = now - Math.max(oldest ?? sighted.since, sighted.since);
  const due = confirmation(sighted, waiting !== undefined);

  const letters =
    reader?.session === sighted.session && waiting
      ? { newest: waiting.oldest, oldest: waiting.oldest }
      : null;

  return [
    {
      ...Struct.omit(sighted, ["due", "letters"]),
      ...(due === undefined ? undefined : { due }),
      ...(waited >= HELD_MAIL_MS ? { letters } : undefined),
    },
  ];
};

export const trackHeldReaders = (
  prior: HeldReadersValue,
  facts: HeldMailFacts,
  now: number
): HeldReadersValue => {
  const names = new Set([
    ...prior.map(({ name }) => name),
    ...(facts.readers?.seen ?? []).map(({ name }) => name),
  ]);

  return [...names].flatMap((name) =>
    trackHeldReader(
      prior.find((item) => item.name === name),
      name,
      facts,
      now
    )
  );
};

export const answerHeldReaders = (
  held: HeldReadersValue,
  answers: ReadonlyMap<string, HeldLettersValue | null | undefined>
): HeldReadersValue =>
  held.map((item) => {
    if (!answers.has(item.name)) {
      return item;
    }

    const letters = answers.get(item.name);

    return letters === undefined
      ? Struct.omit(item, ["letters"])
      : { ...item, letters };
  });

export const heldReaders = (facts: HeldMailFacts, now: number) =>
  (facts.heldReaders ?? []).flatMap(
    ({ due, letters, name, session, since: held, told }) => {
      const reader = facts.readers?.seen.find(
        (item) => item.name === name && item.session === session
      );

      if (
        reader === undefined ||
        letters === undefined ||
        letters === null ||
        due === undefined
      ) {
        return [];
      }

      const since = Math.max(letters.oldest, held);

      const pair = waitingPair(leasedHealth(reader, facts, now));

      if (letters.oldest > due && (!pair || now - since <= 60 * 60_000)) {
        return [];
      }

      const newest = pair?.newest ?? Math.min(letters.newest, due);

      return now - since < HELD_MAIL_MS ||
        readerRecovering(since + HELD_MAIL_MS, facts, now)
        ? []
        : [
            {
              minutes: Math.floor((now - since) / 60_000),
              newest,
              reader,
              since,
              told: told !== undefined && newest <= told,
            },
          ];
    }
  );

export const heldUnknown = (
  { heldReaders: held }: Pick<HeldMailFacts, "heldReaders">,
  name: string
) =>
  (held ?? []).some(
    ({ due, letters, name: mailbox }) =>
      mailbox === name &&
      (letters === null ||
        (letters !== undefined && (due === undefined || letters.oldest > due)))
  );

export const rememberToldLetters = (
  held: HeldReadersValue,
  facts: HeldMailFacts,
  now: number,
  prior?: HeldReadersValue
): HeldReadersValue => {
  const named = new Map(
    heldReaders(facts, now).map(({ newest, reader }) => {
      const pair = waitingPair(leasedHealth(reader, facts, now));

      if (!pair) {
        return [reader.name, newest] as const;
      }

      const previous = prior?.find(
        (item) => item.name === reader.name && item.session === reader.session
      );

      const cutoff =
        previous === undefined ? pair.oldest : previous.seen - HELD_MAIL_MS;

      return [
        reader.name,
        Math.min(newest, Math.max(pair.oldest, cutoff)),
      ] as const;
    })
  );

  return held.map((item) => {
    const told = named.get(item.name);

    return told === undefined ? item : { ...item, told };
  });
};

const unlistedReaders = (facts: HeldMailFacts, now: number) =>
  (facts.heldReaders ?? []).flatMap(({ name, since }) =>
    isUnlisted(facts, name) && holderOf(facts, name, now) !== undefined
      ? [{ name, since: DateTime.formatIso(DateTime.makeUnsafe(since)) }]
      : []
  );

export const reportUnlisted = Effect.fn("Alarm.reportUnlisted")(
  function* reportUnlisted(facts: HeldMailFacts, now: number) {
    const readers = unlistedReaders(facts, now);

    if (readers.length > 0) {
      yield* Console.log(
        JSON.stringify({ alarm: "readers-unlisted", readers })
      );
    }
  }
);

export const reportHeldMail = Effect.fn("Alarm.reportHeldMail")(
  function* reportHeldMail(facts: HeldMailFacts, now: number) {
    if (facts.readersHeldMail !== "print") {
      return;
    }

    const held = heldReaders(facts, now);

    const unlisted = new Set(
      unlistedReaders(facts, now).map(({ name }) => name)
    );

    const unasked = (facts.heldReaders ?? [])
      .filter(({ letters, name }) => letters === null && !unlisted.has(name))
      .map(({ name }) => name);

    if (held.length > 0 || unasked.length > 0) {
      yield* Console.log(
        JSON.stringify({
          alarm: "readers-held-mail",
          held: held.map(({ minutes, reader }) => ({
            host: reader.host,
            minutes,
            name: reader.name,
          })),
          unasked,
        })
      );
    }
  }
);
