import { it } from "@effect/vitest";
import { Console, DateTime, Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import {
  answerHeldReaders,
  heldReaders,
  rememberToldLetters,
  reportHeldMail,
  reportUnlisted,
  trackHeldReaders,
} from "../../../stacks/nest/alarm-held-mail.ts";
import type { HeldReadersValue } from "../../../stacks/nest/alarm-held-mail.ts";
import { READER_RECOVERY_GRACE_MS } from "../../../stacks/nest/alarm-reader-windows.ts";
import { sightReaders } from "../../../stacks/nest/alarm-sources.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { ReaderHeartbeat } from "../../ratking-client/src/reader-health.ts";
import { healthy, MINUTE, recorder, settings } from "./maintenance-fixtures.ts";
import { epoch, integer } from "./nest-rule-generators.ts";

const Mode = Schema.Literals(["off", "print", "warn", "warn"]);

const Minutes = Schema.Union([Schema.Literals([5, 6, 9, 10]), integer(0, 90)]);

const often = <const A extends boolean | string>(value: A) =>
  [value, value, value, value, value, value, value, value] as const;

const Reader = Schema.Struct({
  answer: Schema.Literals([...often("waiting"), "none", "unknown"]),
  lease: Schema.Literals([
    ...often("own"),
    "other",
    "lapsed",
    "unread",
    "unlisted",
    "unlisted",
  ]),
  letter: Schema.Union([
    Schema.Literals([
      ...often("same"),
      "none",
      "more",
      "more",
      "first",
      "last",
    ]),
    Minutes,
  ]),
  opened: Schema.Union([Schema.Null, Schema.Literals([0, 1]), Minutes]),
  session: Schema.Literals([...often("one"), "two"]),
  stuck: Schema.Literals([false, false, false, true]),
});

const Step = Schema.Struct({
  minutes: Schema.Literals([1, 1, 5, 9, 10, 60, 120]),
  read: Schema.Literals([...often(true), false]),
  readers: Schema.Tuple([Reader, Reader]),
  times: Schema.Literals([1, 1, 1, 6]),
});

const steady = (step: typeof Step.Type) => ({
  ...step,
  read: true,
  readers: step.readers.map((reader) => ({
    ...reader,
    answer: "waiting" as const,
    lease: "own" as const,
    session: "one" as const,
    stuck: false,
  })),
});

const Run = {
  calm: Schema.Boolean,
  mode: Mode,
  owned: Schema.Boolean,
  steps: Schema.NonEmptyArray(Step).check(Schema.isMaxLength(12)),
};

const NAMES = ["reader-0", "pi-01a2b3c4"] as const;

const START = 1_800_000_000_000;

const REMIND_MINUTES = 5;

interface Arrival {
  readonly newest: number;
  readonly oldest: number;
}

interface Seen {
  readonly answered: boolean;
  readonly arrived: Arrival | null;
  readonly now: number;
  readonly reader: typeof Reader.Type;
  readonly watched: boolean;
}

const stretch = (
  step: Omit<typeof Step.Type, "readers"> & {
    readonly readers: readonly (typeof Reader.Type)[];
  }
) =>
  Array.from({ length: step.times }, (_, turn) => ({
    ...step,
    readers: step.readers.map((reader) =>
      turn === 0 ? reader : { ...reader, letter: "same" as const }
    ),
  }));

const nextMail = (
  mail: Arrival | null,
  letter: (typeof Reader.Type)["letter"],
  now: number
): Arrival | null => {
  if (letter === "none") {
    return null;
  }

  if (Schema.is(Minutes)(letter)) {
    const at = now - letter * MINUTE;

    return { newest: at, oldest: at };
  }

  if (mail === null || letter === "same") {
    return mail;
  }

  if (letter === "more") {
    return { ...mail, newest: Math.max(mail.newest, now - 10 * MINUTE) };
  }

  const at = letter === "first" ? mail.newest : mail.oldest;

  return { newest: at, oldest: at };
};

const arrivals = (steps: readonly (typeof Step.Type)[], calm: boolean) => {
  let now = START;
  let last: readonly (Arrival | null)[] = [null, null];

  return steps
    .map((step) => (calm ? steady(step) : step))
    .flatMap(stretch)
    .map((step) => {
      now += step.minutes * MINUTE;
      last = step.readers.map(({ letter }, index) =>
        nextMail(last[index] ?? null, letter, now)
      );

      return { ...step, arrived: last, now };
    });
};

type Moment = ReturnType<typeof arrivals>[number];

const unanswered = ({ lease }: typeof Reader.Type) =>
  lease === "unread" || lease === "unlisted";

const mailbox = (
  { lease, session }: typeof Reader.Type,
  arrived: Arrival | null,
  now: number
) => ({
  complete: true,
  lastAck: null,
  lease: {
    expiresAt: lease === "lapsed" ? now : now + MINUTE,
    generation: 1,
    holder: lease === "other" ? "other" : session,
    pane: null,
  },
  ...(arrived === null ? undefined : { oldestUndeliveredAt: arrived.oldest }),
  oldestWake: null,
  quietUnacked: 0,
  retired: false,
});

const factsOf = (
  { arrived, now, read, readers }: Omit<Moment, "minutes" | "times">,
  mode: typeof Mode.Type,
  owned: boolean,
  prior: HeldReadersValue
): typeof AlarmFacts.Type => {
  const facts: typeof AlarmFacts.Type = {
    ...healthy,
    readers: {
      complete: read,
      hosts: [
        { host: "host-a", read },
        { host: "host-b", read: true },
      ],
      seen: read
        ? readers.map(({ opened, session, stuck }, index) => ({
            ...(opened === null
              ? undefined
              : { heldSince: now - opened * MINUTE }),
            host: "host-a",
            idleSeconds: stuck ? 400 : 0,
            lastError: null,
            name: NAMES[index] ?? "",
            owner: index === 1 && owned ? "owner-a" : null,
            session,
            state: "Live",
            verdict: stuck ? ("stuck" as const) : ("running" as const),
          }))
        : [],
    },
    ...(mode === "off" ? undefined : { readersHeldMail: mode }),
    readersLeasedOnly: true,
    wakes: readers.map((reader, index) => ({
      health: unanswered(reader)
        ? null
        : mailbox(reader, arrived[index] ?? null, now),
      name: NAMES[index] ?? "",
      owner: null,
      retired: false,
      ...(reader.lease === "unlisted"
        ? { unlisted: true as const }
        : undefined),
    })),
  };

  if (mode === "off") {
    return facts;
  }

  const held = trackHeldReaders(prior, facts, now);

  return {
    ...facts,
    heldReaders: answerHeldReaders(
      held,
      new Map(
        held
          .filter(
            ({ letters, name, seen }) =>
              letters === null &&
              seen === now &&
              readers[name === NAMES[0] ? 0 : 1]?.lease !== "unlisted"
          )
          .map(({ name }) => {
            const index = name === NAMES[0] ? 0 : 1;
            const answer = readers[index]?.answer;

            const since = answer === "waiting" ? arrived[index] : undefined;

            return [name, answer === "unknown" ? null : since];
          })
      )
    ),
  };
};

const absent = ({ reader, watched }: Seen) =>
  watched && reader.lease === "unlisted" && reader.opened !== null;

const holds = (seen: Seen) =>
  absent(seen) ||
  (seen.watched && seen.reader.lease === "own" && seen.arrived !== null);

const starts = ({ now, reader }: Seen) => now - (reader.opened ?? 0) * MINUTE;

const chainOf = (history: readonly Seen[]): readonly Seen[] => {
  const last = history.at(-1);
  const chain: Seen[] = [];

  if (last === undefined) {
    return chain;
  }

  let { now } = last;
  let session: string | null = null;

  for (const seen of history.toReversed()) {
    const { arrived, reader } = seen;
    const known = !unanswered(reader);

    const live =
      reader.lease === "own" || reader.lease === "lapsed" || absent(seen)
        ? reader.session
        : null;

    if (
      now - seen.now >= 10 * MINUTE ||
      (known && arrived === null) ||
      reader.lease === "other" ||
      (session !== null && live !== null && live !== session)
    ) {
      break;
    }

    session ??= live;

    if (holds(seen)) {
      chain.push(seen);
      ({ now } = seen);
    }
  }

  return chain;
};

const judge = (history: readonly Seen[]) => {
  const last = history.at(-1);
  const chain = chainOf(history);

  if (last === undefined || chain.length === 0) {
    return { minutes: 0, status: "quiet" as const };
  }

  const known = unanswered(last.reader) ? null : last.arrived;
  const since = Math.max(known?.oldest ?? 0, Math.min(...chain.map(starts)));
  const minutes = (last.now - since) / MINUTE;

  if (minutes < 10) {
    return { minutes, status: "quiet" as const };
  }

  if (!holds(last) || absent(last) || last.reader.answer === "unknown") {
    return { minutes, status: "unasked" as const };
  }

  if (last.reader.answer === "none") {
    return { minutes, status: "quiet" as const };
  }

  const due = chain.slice(1).find(({ answered }) => answered)?.arrived?.newest;
  const { newest, oldest } = last.arrived ?? { newest: 0, oldest: 0 };

  return due === undefined || oldest > due
    ? { minutes, status: "first" as const }
    : {
        minutes,
        reported: Math.min(newest, due),
        status: "held" as const,
      };
};

const follow = (
  histories: readonly Seen[][],
  { arrived, now, read, readers }: Moment,
  owned: boolean
) =>
  readers.map((reader, index) => {
    const history = histories[index] ?? [];

    const seen = {
      answered: false,
      arrived: arrived[index] ?? null,
      now,
      reader,
      watched: read && (index === 0 || owned),
    };

    const verdict = judge([...history, seen]);

    history.push({
      ...seen,
      answered: verdict.status === "held" || verdict.status === "first",
    });

    return { reported: 0, ...verdict, chain: chainOf(history), reader };
  });

it.effect.prop(
  "only when set to warn does a reader raise readers.stuck by leaving a letter waiting for ten minutes while its session keeps coming back to the mailbox: a new lease within ten minutes changes nothing, both rules share one message that names each reader once, says since when its letter has waited, what to do about it and that a further reader waits for the next reminder, a session that never got a name is left out, it is named from the second check on that sees the same mail waiting, a reminder comes, once it is due, only for a letter newer than the last one reported or a reader the first rule sees too, and an all-clear only once neither rule sees any reader it knew of",
  Run,
  ({ calm, mode, owned, steps }) =>
    Effect.gen(function* proveModel() {
      const output = recorder();
      const known = new Set<string>();
      const told = new Map<string, { at: number; reported: number }>();
      const histories: Seen[][] = [[], []];
      let journal = emptyJournal;
      let last: number | null = null;

      for (const step of arrivals(steps, calm)) {
        const { now, read } = step;
        const before = output.sent.length;

        journal = yield* alarmCycle(
          journal,
          factsOf(step, mode, owned, journal.sources.heldReaders ?? []),
          now,
          {
            ...settings,
            owners: { readers: "desk-invalid" },
            renotifyMinutes: REMIND_MINUTES,
          },
          output.ports
        );

        const views = follow(histories, step, owned).map(
          ({ chain, minutes, reader, reported, status }, index) => {
            const arrived = step.arrived[index] ?? null;
            const listed = read && (index === 0 || owned);

            return {
              chain,
              held: mode === "warn" && status === "held",
              idle:
                listed &&
                reader.stuck &&
                reader.lease === "own" &&
                arrived !== null &&
                now - arrived.oldest > 5 * MINUTE,
              name: NAMES[index] ?? "",
              reported,
              since: DateTime.formatIso(
                DateTime.makeUnsafe(now - minutes * MINUTE)
              ),
              unsure:
                listed &&
                (mode === "warn"
                  ? unanswered(reader) ||
                    status === "unasked" ||
                    status === "first"
                  : unanswered(reader) && reader.stuck),
            };
          }
        );

        const names = views
          .filter(({ held, idle }) => held || idle)
          .map(({ name }) => name);

        for (const { chain, name, unsure } of views) {
          if (names.includes(name)) {
            known.add(name);
          } else if (read && !unsure) {
            known.delete(name);
          }

          if (!chain.some((seen) => seen.now === told.get(name)?.at)) {
            told.delete(name);
          }
        }

        const news = views.some(
          ({ held, idle, name, reported }) =>
            idle || (held && reported > (told.get(name)?.reported ?? 0))
        );

        const sent = output.sent
          .slice(before)
          .filter(({ key }) => key.startsWith("readers."))
          .map(({ key, text }) => ({
            key,
            names: text.startsWith("🚨")
              ? (text.match(/reader-\d|pi-\w+/gu) ?? [])
              : [],
            text,
          }));

        const fires =
          names.length > 0 &&
          (last === null || (news && now - last >= REMIND_MINUTES * MINUTE));

        const over = names.length === 0 && last !== null && known.size === 0;

        expect(
          sent.map(({ key, names: named }) => ({ key, names: named }))
        ).toEqual(fires || over ? [{ key: "readers.stuck", names }] : []);

        if (fires) {
          last = now;

          expect(
            sent.flatMap(
              ({ text }) => text.match(/waiting \d+m, since \S+Z/gu) ?? []
            )
          ).toEqual(
            views
              .filter(({ held }) => held)
              .map(
                ({ since }) =>
                  `waiting ${Math.floor((now - Date.parse(since)) / MINUTE)}m, since ${since}`
              )
          );
          expect(sent[0]?.text).toMatch(
            /What to do: send that reader a letter.+restart it under the same name on the same machine.+another reader that gets stuck.+next reminder/u
          );

          for (const { held, name, reported } of views) {
            if (held) {
              told.set(name, { at: now, reported });
            }
          }
        } else if (over) {
          last = null;
        }
      }
    }),
  { arbitrary: { runs: 3000 } }
);

const HeldLine = Schema.Struct({
  alarm: Schema.Literal("readers-held-mail"),
  held: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      minutes: Schema.Int,
      name: Schema.String,
    })
  ),
  unasked: Schema.Array(Schema.String),
});

const UnlistedLine = Schema.Struct({
  alarm: Schema.Literal("readers-unlisted"),
  readers: Schema.Array(
    Schema.Struct({ name: Schema.String, since: Schema.String })
  ),
});

const PrintedLine = Schema.fromJsonString(
  Schema.Union([HeldLine, UnlistedLine])
);

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name.localeCompare(b.name);

const inOrder = (line: typeof PrintedLine.Type) =>
  line.alarm === "readers-unlisted"
    ? line.readers.toSorted(byName)
    : {
        held: line.held.toSorted(byName),
        unasked: line.unasked.toSorted(),
      };

it.effect.prop(
  "set to print, each check logs one line with the name, host and minutes of every reader that leaves a letter waiting and the names whose mail could not be checked, and no line in any other mode or when there is none; a live named reader that the alarm has no address for gets a line of its own from the first check on, with its name and since when its session has held the mailbox, whether the rule prints or warns",
  Run,
  ({ calm, mode, owned, steps }) =>
    Effect.gen(function* provePrint() {
      const histories: Seen[][] = [[], []];
      let prior: HeldReadersValue = [];

      for (const step of arrivals(steps, calm)) {
        const lines: string[] = [];
        const facts = factsOf(step, mode, owned, prior);

        yield* reportHeldMail(facts, step.now).pipe(
          Effect.andThen(reportUnlisted(facts, step.now)),
          Effect.provideService(Console.Console, {
            ...console,
            log: (line: string) => {
              lines.push(line);
            },
          })
        );
        prior = facts.heldReaders ?? [];

        const views = follow(histories, step, owned).map((view, index) => ({
          ...view,
          name: NAMES[index] ?? "",
        }));

        const held = views
          .filter(({ status }) => status === "held")
          .map(({ minutes, name }) => ({
            host: "host-a",
            minutes: Math.floor(minutes),
            name,
          }));

        const unlisted = views
          .filter(({ chain }) => {
            const [seen] = chain;

            return seen !== undefined && seen.now === step.now && absent(seen);
          })
          .map(({ chain, name }) => ({
            name,
            since: DateTime.formatIso(
              DateTime.makeUnsafe(Math.min(...chain.map(starts)))
            ),
          }));

        const unasked = views
          .filter(
            ({ name, status }) =>
              status === "unasked" &&
              !unlisted.some((reader) => reader.name === name)
          )
          .map(({ name }) => name);

        const printed = yield* Schema.decodeEffect(Schema.Array(PrintedLine))(
          lines
        );

        expect(printed.map((line) => inOrder(line))).toEqual([
          ...(mode === "print" && held.length + unasked.length > 0
            ? [inOrder({ alarm: "readers-held-mail", held, unasked })]
            : []),
          ...(mode !== "off" && unlisted.length > 0
            ? [inOrder({ alarm: "readers-unlisted", readers: unlisted })]
            : []),
        ]);
      }
    }),
  { arbitrary: { runs: 1500 } }
);

it.prop(
  "a letter that falls due during a planned stop, or within three minutes after it, is held against no reader, nor counted as reported, until those minutes are over; one that falls due at any other time is reported at once",
  {
    arrived: integer(-30, 20),
    kind: Schema.Literals(["backup", "receipt"]),
    seconds: integer(1, 480),
    start: epoch,
  },
  ({ arrived, kind, seconds, start }) => {
    const from = Math.floor(start / 1000) * 1000;
    const end = from + seconds * 1000;
    const letter = from + arrived * MINUTE;
    const due = letter + 10 * MINUTE;
    const quietUntil = end + READER_RECOVERY_GRACE_MS;

    const window = (now: number) =>
      kind === "backup"
        ? { backup: { end: now < end ? null : end, start: from } }
        : {
            windows: [
              {
                approval: "fixture",
                celldAfter: null,
                celldBefore: { entered: "before", pid: 1 },
                end: end / 1000,
                kind: "window" as const,
                reason: "planned stop",
                result: "success" as const,
                start: from / 1000,
              },
            ],
          };

    const reported = (now: number) => {
      const facts = {
        ...factsOf(
          {
            arrived: [{ newest: letter, oldest: letter }, null],
            now,
            read: true,
            readers: [
              {
                answer: "waiting",
                lease: "own",
                letter: "same",
                opened: 1440,
                session: "one",
                stuck: false,
              },
              {
                answer: "none",
                lease: "own",
                letter: "none",
                opened: null,
                session: "one",
                stuck: false,
              },
            ],
          },
          "warn",
          false,
          [
            {
              due: letter,
              name: NAMES[0],
              seen: now,
              session: "one",
              since: now - 1440 * MINUTE,
            },
          ]
        ),
        ...window(now),
      };

      const named = heldReaders(facts, now).length > 0;
      const [held] = rememberToldLetters(facts.heldReaders ?? [], facts, now);

      expect(held?.told).toBe(named ? letter : undefined);

      return named;
    };

    const covered = due >= from && due <= quietUntil;

    expect(reported(due - 1)).toBe(false);

    if (due >= end || kind === "backup") {
      expect(reported(due)).toBe(!covered);
    }

    if (covered) {
      expect(reported(Math.max(due, quietUntil))).toBe(false);
    }

    expect(reported(Math.max(due, quietUntil) + 1)).toBe(true);
  },
  { arbitrary: { runs: 2000 } }
);

it.effect.prop(
  "a crowd message names first the five readers that have waited longest, by their own quiet time or by their letter",
  {
    now: epoch,
    waits: Schema.Array(
      Schema.Struct({ idle: integer(0, 90), letter: integer(10, 90) })
    ).check(Schema.isBetweenLength(10, 14)),
  },
  ({ now, waits }) =>
    Effect.gen(function* proveOrder() {
      const output = recorder();

      yield* alarmCycle(
        emptyJournal,
        {
          ...healthy,
          heldReaders: waits.map(({ letter }, index) => ({
            due: now,
            letters: {
              newest: now - letter * MINUTE,
              oldest: now - letter * MINUTE,
            },
            name: `reader-${index}`,
            seen: now,
            session: `session-${index}`,
            since: 0,
          })),
          readers: {
            complete: true,
            seen: waits.map(({ idle }, index) => ({
              host: "host-a",
              idleSeconds: idle * 60,
              lastError: null,
              name: `reader-${index}`,
              owner: null,
              session: `session-${index}`,
              state: "Live",
              verdict: "running" as const,
            })),
          },
          readersHeldMail: "warn",
          readersLeasedOnly: true,
        },
        now,
        { ...settings, owners: { readers: "desk-invalid" } },
        output.ports
      );

      const message = output.sent.find(({ key }) => key.startsWith("readers."));

      expect(message?.key).toBe("readers.crowd");
      expect(message?.text.match(/reader-\d+(?= on host-)/gu)).toEqual(
        waits
          .map(({ idle, letter }, index) => ({
            longest: Math.max(idle, letter),
            name: `reader-${index}`,
          }))
          .toSorted((a, b) => b.longest - a.longest)
          .slice(0, 5)
          .map(({ name }) => name)
      );
    }),
  { arbitrary: { runs: 300 } }
);

it.prop(
  "a sighting says since when the reader has held its lease, and nothing when it holds none",
  { held: Schema.NullOr(integer(0, 600)), now: epoch },
  ({ held, now }) => {
    const at = DateTime.makeUnsafe;

    const beat = ReaderHeartbeat.make({
      lastConsumeOk: at(now),
      lastError: null,
      leaseHeldSince: held === null ? null : at(now - held * 1000),
      name: "reader",
      pid: 1,
      startedAt: at(now - 600_000),
      state: "Live",
      updatedAt: at(now),
    });

    expect(
      sightReaders("host-a", [{ alive: true, beat }], now).map(
        ({ heldSince }) => heldSince
      )
    ).toEqual([held === null ? undefined : now - held * 1000]);
  }
);

it.prop(
  "the setting is refused unless the lease rule and the letter check are on",
  {
    feed: Schema.Boolean,
    leasedOnly: Schema.UndefinedOr(Schema.Boolean),
    mode: Mode,
  },
  ({ feed, leasedOnly, mode }) => {
    const decoded = Schema.decodeUnknownOption(AlarmSettings)({
      ...settings,
      owners: { ...settings.owners, readers: settings.musterDesk },
      ...(feed ? { mailboxFeed: true } : undefined),
      ...(mode === "off" ? undefined : { readersHeldMail: mode }),
      ...(leasedOnly === undefined
        ? undefined
        : { readersLeasedOnly: leasedOnly }),
    });

    expect(Option.isSome(decoded)).toBe(
      mode === "off" || (feed && leasedOnly === true)
    );
  }
);
