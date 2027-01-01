import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Waiting from "@rat-king/lexicon/mailbox.waitingState";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  healthy,
  recorder,
  settings,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { startNotes } from "../../../stacks/nest/alarm-feed.ts";
import { askHeldMail } from "../../../stacks/nest/alarm-held-mail-collector.ts";
import { heldReaders } from "../../../stacks/nest/alarm-held-mail.ts";
import type { HeldReadersValue } from "../../../stacks/nest/alarm-held-mail.ts";
import { feedFact } from "../../../stacks/nest/alarm-letter-readings.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

const MINUTE = 60_000;

const idOf = (index: number) => `3mxcx45mn7se${"234567"[index]}`;

const sample = {
  base: StageConfig,
  minutes: Schema.Literals([10, 11, 300]),
  ship: ShipSettings,
};

const compareAnswers = Effect.fn("Test.compareAnswers")(
  function* compareAnswers(
    base: typeof StageConfig.Type,
    ship: typeof ShipSettings.Type,
    minutes: number
  ) {
    yield* TestClock.setTime(NOW);
    const requests: string[] = [];

    const origin = yield* localServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ state: "waiting" }));
    });

    const { config, systemd } = yield* alarmStage(base, ship, origin, [
      "desk-0",
      "desk-1",
    ]);

    const name = "desk-1";
    const session = "session";
    const did = "did:web:desk-1.invalid";
    const since = NOW - minutes * MINUTE;

    const reader = {
      heldSince: since,
      host: "host-a",
      idleSeconds: 0,
      lastError: null,
      name,
      owner: null,
      session,
      state: "Live",
      verdict: "running" as const,
    };

    const prior = [
      {
        letters: { newest: since, oldest: since },
        name,
        seen: NOW - MINUTE,
        session,
        since,
        told: since,
      },
    ];

    const letter = {
      at: since,
      id: idOf(0),
      recipient: did,
      sender: "did:web:desk-0.invalid",
    };

    const health = {
      complete: false,
      lastAck: null,
      lease: {
        expiresAt: NOW + MINUTE,
        generation: 1,
        holder: session,
        pane: null,
      },
      oldestWake: null,
      quietUnacked: 0,
      retired: false,
    };

    const check = Effect.fn("Test.check")(function* check(
      answer:
        | (typeof health & {
            oldestUndeliveredAt?: number;
            newestWaitingAt?: number | null;
            waitingSince?: number | null;
          })
        | null,
      behind?: boolean,
      remembered: HeldReadersValue = prior,
      present?: boolean
    ) {
      const facts = {
        ...healthy,
        mailboxFeed: {
          behind: behind ?? false,
          doubt: behind ?? false,
          full: [],
          letters: [],
          waiting: { [did]: { newest: letter, oldest: letter } },
        },
        readers: { complete: true, seen: present === false ? [] : [reader] },
        readersHeldMail: "warn" as const,
        wakes: [{ did, health: answer, name, owner: null, retired: false }],
      };

      const answers = yield* askHeldMail(config, remembered, facts).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
        Effect.provide(systemd)
      );

      return {
        entries: answers.heldReaders,
        held: heldReaders({ ...facts, ...answers }, NOW),
      };
    });

    return {
      check,
      config,
      did,
      health,
      letter,
      name,
      reader,
      requests,
      since,
      systemd,
    };
  }
);

it.effect.prop(
  "an omitted waiting time still checks the Traffic sample",
  sample,
  ({ base, minutes, ship }) =>
    Effect.gen(function* missing() {
      const { check, health, requests, since } = yield* compareAnswers(
        base,
        ship,
        minutes
      );

      const fallback = { ...health, oldestUndeliveredAt: since };
      expect((yield* check(fallback, true)).held).toEqual([]);
      expect(requests).toHaveLength(0);
      expect((yield* check(fallback)).held).toMatchObject([
        { minutes, told: true },
      ]);
      expect(requests.length).toBeGreaterThan(0);
      requests.length = 0;
      expect(
        (yield* check({ ...fallback, waitingSince: null })).held
      ).toMatchObject([{ minutes, told: true }]);
      expect(requests.length).toBeGreaterThan(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a failed health read preserves the last sighting without confirming it or asking Traffic",
  sample,
  ({ base, minutes, ship }) =>
    Effect.gen(function* failed() {
      const { check, requests, since } = yield* compareAnswers(
        base,
        ship,
        minutes
      );

      const result = yield* check(null);
      expect(result.held).toEqual([]);
      expect(result.entries).toMatchObject([
        { due: since, letters: null, seen: NOW - MINUTE, told: since },
      ]);
      expect(requests).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "the mailbox can confirm or clear a wait despite a gap; a moving wait over an hour qualifies but a different holder starts over",
  sample,
  ({ base, minutes, ship }) =>
    Effect.gen(function* answered() {
      const { check, health, requests, since } = yield* compareAnswers(
        base,
        ship,
        minutes
      );

      const dated = {
        ...health,
        newestWaitingAt: NOW - 1,
        waitingSince: since,
      };

      const first = yield* check(dated, true, []);
      expect(first.held).toEqual([]);
      expect(first.entries).toMatchObject([
        { letters: { newest: since, oldest: since } },
      ]);
      expect(
        (yield* check(dated, true, first.entries, false)).entries
      ).toMatchObject([{ letters: null }]);
      expect(
        (yield* check(
          { ...dated, oldestUndeliveredAt: NOW },
          true,
          first.entries
        )).held
      ).toMatchObject([{ minutes, newest: NOW - 1 }]);
      const moved = minutes > 60 ? [{ minutes: minutes - 1 }] : [];

      expect(
        (yield* check(
          { ...dated, waitingSince: since + 1 },
          true,
          first.entries
        )).held
      ).toMatchObject(moved);
      expect((yield* check(dated, true, first.entries)).held).toMatchObject([
        { minutes, told: false },
      ]);
      expect(
        (yield* check({ ...dated, waitingSince: since + 1 })).held
      ).toMatchObject(moved);
      expect(
        (yield* check({
          ...dated,
          lease: { ...health.lease, holder: "other" },
        })).held
      ).toEqual([]);
      expect(
        (yield* check({
          ...health,
          newestWaitingAt: null,
          oldestUndeliveredAt: since,
          waitingSince: null,
        })).entries
      ).toEqual([]);
      expect(requests).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a fresh arrival cannot confirm a moving wait across missing health or a switch to Traffic",
  [StageConfig, ShipSettings],
  ([base, ship]) =>
    Effect.gen(function* movingWait() {
      const { config, did, health, letter, name, reader, systemd } =
        yield* compareAnswers(base, ship, 10);

      for (const mode of ["failed", "log", "older"] as const) {
        let journal = emptyJournal;
        const { ports, sent } = recorder();
        const notices: number[] = [];

        for (const minute of [10, 11, 12, 13]) {
          const now = NOW + minute * MINUTE;
          yield* TestClock.setTime(now);
          const older = mode === "older";
          const cleared = minute === 13 && !older;

          const oldest =
            NOW + (minute > 10 ? 2 : 0) * MINUTE - (older ? 20 * MINUTE : 0);

          const newest = NOW + (older ? -10 : 10) * MINUTE;
          const log = mode === "log" && (minute === 11 || minute === 12);
          const dueLetter = { ...letter, at: oldest };

          const facts = {
            ...healthy,
            mailboxFeed: {
              behind: false,
              doubt: false,
              full: [],
              letters: [],
              waiting:
                minute === 11 || cleared
                  ? {}
                  : { [did]: { newest: dueLetter, oldest: dueLetter } },
            },
            readers: {
              complete: true,
              hosts: [{ host: reader.host, read: true }],
              seen: [{ ...reader, heldSince: NOW - 60 * MINUTE }],
            },
            readersHeldMail: "warn" as const,
            readersLeasedOnly: true as const,
            wakes: [
              {
                did,
                health:
                  minute === 11 && !log
                    ? null
                    : {
                        ...health,
                        lease: { ...health.lease, expiresAt: now + MINUTE },
                        oldestUndeliveredAt: oldest,
                        waitingSince: cleared ? null : oldest,
                        ...(log
                          ? undefined
                          : { newestWaitingAt: cleared ? null : newest }),
                      },
                name,
                owner: null,
                retired: false,
              },
            ],
          };

          const answer = yield* askHeldMail(
            config,
            journal.sources.heldReaders,
            facts
          ).pipe(
            Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
            Effect.provide(systemd)
          );

          journal = yield* alarmCycle(
            journal,
            { ...facts, ...answer },
            now,
            settings,
            ports
          );

          if (sent.length > notices.length) {
            notices.push(minute);
          }
        }

        expect(notices).toEqual(mode === "older" ? [13] : []);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1 } }
);

it.effect.prop(
  "a moving wait requires a previous observation, both server times and strictly over an hour on both clocks",
  [StageConfig, ShipSettings],
  ([base, ship]) =>
    Effect.gen(function* hour() {
      for (const minutes of [60, 61, 62]) {
        const { check, health, since } = yield* compareAnswers(
          base,
          ship,
          minutes
        );

        const earlier = since - MINUTE;

        const prior = [
          {
            letters: { newest: earlier, oldest: earlier },
            name: "desk-1",
            seen: NOW - MINUTE,
            session: "session",
            since,
          },
        ];

        const answer = {
          ...health,
          newestWaitingAt: NOW,
          oldestUndeliveredAt: since,
          waitingSince: since,
        };

        expect((yield* check(answer, true, [])).held).toEqual([]);
        expect((yield* check(answer, true, prior)).held).toHaveLength(
          minutes > 60 ? 1 : 0
        );
        expect(
          (yield* check(
            { ...answer, waitingSince: since + MINUTE },
            true,
            prior
          )).held
        ).toHaveLength(minutes > 61 ? 1 : 0);
        expect(
          (yield* check(
            { ...health, oldestUndeliveredAt: since },
            false,
            prior
          )).held
        ).toEqual([]);
        expect(
          (yield* check({ ...answer, waitingSince: since - 1 }, true, prior))
            .held
        ).toHaveLength(minutes > 60 ? 1 : 0);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1 } }
);

const bursts = [
  { arrivals: [0, 1], notices: [11, 131] },
  { arrivals: [0, 5], notices: [11, 131] },
  { arrivals: [0, 1, 2], notices: [11, 131] },
  { arrivals: [0, 60, 125], notices: [11, 131, 251] },
  { arrivals: [0, 12], notices: [11, 131] },
  { arrivals: [0, 125], notices: [11, 131, 251] },
];

const days = ["pair", "single", "gap", "mixed"] as const;

for (const { mode, burst } of [
  ...days.map((day) => ({ burst: undefined, mode: day })),
  ...bursts.map((row) => ({ burst: row, mode: "pair" as const })),
]) {
  it.effect.prop(
    `held mail (${burst?.arrivals.join(",") ?? mode}): remind at two-hour intervals only for new arrivals, retry after missing evidence`,
    [StageConfig, ShipSettings],
    ([base, ship]) =>
      Effect.gen(function* reminders() {
        const { config, did, health, letter, name, reader, requests, systemd } =
          yield* compareAnswers(base, ship, 10);

        const { ports, sent } = recorder();
        let journal = emptyJournal;
        const notices: number[] = [];

        const end = burst ? 380 : 1440;

        for (let minute = 0; minute < end; minute += minute === 10 ? 1 : 5) {
          const now = NOW + minute * MINUTE;
          yield* TestClock.setTime(now);

          const last =
            burst?.arrivals.findLast((at) => at <= minute) ??
            Math.floor(minute / 30) * 30;

          const newest = mode === "single" ? NOW : NOW + last * MINUTE;

          const sampled =
            mode === "single"
              ? NOW
              : NOW + Math.floor((minute - 10) / 30) * 30 * MINUTE;

          const fallback =
            (mode === "mixed" && minute % 2 === 1) ||
            (mode === "gap" && (minute === 131 || minute === 136));

          const facts = {
            ...healthy,
            mailboxFeed: {
              behind: mode === "gap" && minute === 131,
              doubt: false,
              full: [],
              letters: [],
              waiting: {
                [did]: {
                  newest: { ...letter, at: sampled },
                  oldest: { ...letter, at: NOW },
                },
              },
            },
            readers: {
              complete: true,
              hosts: [{ host: reader.host, read: true }],
              seen: [{ ...reader, heldSince: NOW }],
            },
            readersHeldMail: "warn" as const,
            readersLeasedOnly: true as const,
            wakes: [
              {
                did,
                health: {
                  ...health,
                  lease: { ...health.lease, expiresAt: now + MINUTE },
                  oldestUndeliveredAt: NOW,
                  waitingSince: NOW,
                  ...(fallback ? undefined : { newestWaitingAt: newest }),
                },
                name,
                owner: null,
                retired: false,
              },
            ],
          };

          const answer = yield* askHeldMail(
            config,
            journal.sources.heldReaders,
            facts
          ).pipe(
            Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
            Effect.provide(systemd)
          );

          const before = sent.length;
          journal = yield* alarmCycle(
            journal,
            { ...facts, ...answer },
            now,
            { ...settings, renotifyMinutes: 120 },
            ports
          );

          if (sent.length !== before) {
            notices.push(minute);
          }
        }

        if (burst) {
          expect(notices).toEqual(burst.notices);

          return;
        }

        const retry = { gap: 10, mixed: 5, pair: 0, single: 0 };

        const expected = Array.from(
          { length: 12 },
          (_, i) => 11 + i * 120 + (i > 0 ? retry[mode] : 0)
        );

        expect(notices).toEqual(mode === "single" ? [11] : expected);
        expect(requests.length > 0).toBe(mode === "mixed" || mode === "gap");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { arbitrary: { runs: 1 } }
  );
}

const State = Schema.Literals([
  "waiting",
  "waiting",
  "waiting",
  "waiting",
  "listed",
  "settled",
  "notHere",
  "refused",
]);

const Letter = Schema.Struct({
  age: Schema.Union([
    Schema.Literals([9, 10]),
    Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 0 })),
  ]),
  overtaken: Schema.Literals([true, false, false, false]),
  state: State,
});

const gone = (state: typeof State.Type) =>
  state === "settled" || state === "notHere";

const at = ({ age }: typeof Letter.Type) => NOW - age * MINUTE;

const waitingOf = (
  due: readonly (typeof Letter.Type)[]
): Pick<HeldReadersValue[number], "letters"> => {
  const [oldest] = due;
  const newest = due.at(-1);

  if (
    newest?.state === "refused" ||
    (newest !== undefined && gone(newest.state) && oldest?.state === "refused")
  ) {
    return { letters: null };
  }

  const waiting = due.filter(
    (letter) =>
      letter.state === "waiting" && (letter === oldest || letter === newest)
  );

  const [first] = waiting;

  return newest?.state === "listed" || first === undefined
    ? {}
    : { letters: { newest: at(waiting.at(-1) ?? first), oldest: at(first) } };
};

const expected = ({
  feed,
  leased,
  before,
  letters: drawn,
  oldest,
  opened,
  remembered,
}: {
  readonly before: number;
  readonly feed: string;
  readonly leased: boolean;
  readonly letters: readonly (typeof Letter.Type)[];
  readonly oldest: number | undefined;
  readonly opened: number;
  readonly remembered: number | null;
}) => {
  const recalled = remembered !== null && remembered < 10;
  const held = recalled ? 300 : opened;

  if (oldest === undefined || !(leased || recalled)) {
    return { entry: [], minutes: [], questions: 0 };
  }

  const suspect = held >= 10 && oldest >= 10;
  const answerable = feed === "read" && leased;

  const due = drawn.filter(({ age, overtaken }) => !overtaken && age >= 10);
  const found = answerable ? waitingOf(due) : { letters: null };
  const oldestWaiting = found.letters?.oldest ?? Number.POSITIVE_INFINITY;

  const confirmed =
    suspect && recalled && oldestWaiting <= NOW - before * MINUTE;

  return {
    entry: [
      {
        ...(recalled ? { due: NOW - before * MINUTE } : undefined),
        ...(suspect ? found : undefined),
        name: "desk-1",
        seen: leased ? NOW : NOW - (remembered ?? 0) * MINUTE,
        session: "session",
        since: NOW - held * MINUTE,
      },
    ],
    minutes: confirmed ? [Math.min((NOW - oldestWaiting) / MINUTE, held)] : [],
    questions: suspect && answerable ? 2 : 0,
  };
};

const unlisted = ({
  before,
  opened,
  remembered,
}: {
  readonly before: number;
  readonly opened: number;
  readonly remembered: number | null;
}) => {
  const recalled = remembered !== null && remembered < 10;
  const held = recalled ? 300 : opened;

  return {
    entry: [
      {
        ...(recalled ? { due: NOW - before * MINUTE } : undefined),
        ...(held >= 10 ? { letters: null } : undefined),
        name: "desk-1",
        seen: NOW,
        session: "session",
        since: NOW - held * MINUTE,
      },
    ],
    minutes: [],
    questions: 0,
  };
};

it.effect.prop(
  "a reader is held to a letter only when the mailbox itself still has it waiting and unlisted and no later letter was taken, counted from when the alarm first saw its session there unless that was over ten minutes ago without a sight since; whether the feed knows the reader's name makes no difference; what the mailbox or the feed can't answer stays open, so does a reader the alarm has no address for, without a question, and a reader without old mail costs no question",
  {
    base: StageConfig,
    before: Schema.Literals([0, 10, 30]),
    feed: Schema.Literals([
      "read",
      "read",
      "read",
      "read",
      "read",
      "read",
      "behind",
      "doubt",
      "none",
    ]),
    leased: Schema.Literals([true, true, true, false]),
    letters: Schema.Array(Letter).check(Schema.isMaxLength(5)),
    listed: Schema.Literals([true, true, true, true, false]),
    mode: Schema.Literals(["off", "print", "warn"]),
    named: Schema.Boolean,
    opened: Schema.Literals([9, 10, 240, 240]),
    remembered: Schema.NullOr(Schema.Literals([1, 9, 10])),
    ship: ShipSettings,
  },
  ({
    base,
    before,
    feed,
    leased,
    listed,
    letters: drawn,
    mode,
    named,
    opened,
    remembered,
    ship,
  }) =>
    Effect.gen(function* proof() {
      yield* TestClock.setTime(NOW);

      const letters = drawn.toSorted((left, right) => right.age - left.age);
      const asked: number[] = [];

      const origin = yield* localServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://fixture.invalid");
        const id = url.searchParams.get("messageId");
        const index = letters.findIndex((_, place) => idOf(place) === id);
        const state = letters[index]?.state;
        const known = url.pathname === Waiting.Method.path;

        asked.push(index);
        response.writeHead(known && state !== "refused" ? 200 : 403, {
          "content-type": "application/json",
        });
        response.end(JSON.stringify({ state }));
      });

      const { config, systemd } = yield* alarmStage(base, ship, origin, [
        "desk-0",
        "desk-1",
      ]);

      const oldest = letters.find(({ state }) => !gone(state))?.age;

      const facts = {
        ...healthy,
        mailboxFeed:
          feed === "none"
            ? null
            : feedFact(
                {
                  ...startNotes([]),
                  behind: feed === "behind",
                  checked: NOW,
                  doubt: feed === "doubt",
                  letters: letters.map(({ age, overtaken }, index) => ({
                    at: NOW - age * MINUTE,
                    id: idOf(index),
                    mailbox: "known",
                    number: index,
                    ...(overtaken ? { overtaken: NOW } : undefined),
                    recipient: "did:web:desk-1.invalid",
                    sender: "did:web:desk-0.invalid",
                  })),
                },
                new Map(named ? [["did:web:desk-1.invalid", "desk-1"]] : [])
              ),
        readers: {
          complete: true,
          seen: [
            {
              heldSince: NOW - opened * MINUTE,
              host: "host-a",
              idleSeconds: 0,
              lastError: null,
              name: "desk-1",
              owner: null,
              session: "session",
              state: "Live",
              verdict: "running" as const,
            },
          ],
        },
        ...(mode === "off" ? undefined : { readersHeldMail: mode }),
        wakes: [
          {
            health: listed
              ? {
                  complete: true,
                  lastAck: null,
                  lease: {
                    expiresAt: leased ? NOW + MINUTE : NOW,
                    generation: 1,
                    holder: "session",
                    pane: null,
                  },
                  ...(oldest === undefined
                    ? undefined
                    : { oldestUndeliveredAt: NOW - oldest * MINUTE }),
                  oldestWake: null,
                  quietUnacked: 0,
                  retired: false,
                }
              : null,
            name: "desk-1",
            owner: null,
            retired: false,
            ...(listed
              ? { did: "did:web:desk-1.invalid" }
              : { unlisted: true as const }),
          },
        ],
      };

      const answers = yield* askHeldMail(
        config,
        remembered === null
          ? undefined
          : [
              {
                due: NOW - 240 * MINUTE,
                letters: {
                  newest: NOW - before * MINUTE,
                  oldest: NOW - 240 * MINUTE,
                },
                name: "desk-1",
                seen: NOW - remembered * MINUTE,
                session: "session",
                since: NOW - 300 * MINUTE,
              },
            ],
        facts
      ).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]),
        Effect.provide(systemd)
      );

      const { entry, minutes, questions } = listed
        ? expected({
            before,
            feed,
            leased,
            letters,
            oldest: mode === "off" ? undefined : oldest,
            opened,
            remembered,
          })
        : unlisted({ before, opened, remembered });

      expect(answers).toEqual(mode === "off" ? {} : { heldReaders: entry });

      expect(
        heldReaders({ ...facts, ...answers }, NOW).map((held) => held.minutes)
      ).toEqual(minutes);

      expect(asked.length).toBeLessThanOrEqual(questions);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 1500 }, timeout: 60_000 }
);
