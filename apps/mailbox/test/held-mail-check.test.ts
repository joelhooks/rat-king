import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Waiting from "@rat-king/lexicon/mailbox.waitingState";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { healthy } from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { startNotes } from "../../../stacks/nest/alarm-feed.ts";
import { askHeldMail } from "../../../stacks/nest/alarm-held-mail-collector.ts";
import { heldReaders } from "../../../stacks/nest/alarm-held-mail.ts";
import type { HeldReadersValue } from "../../../stacks/nest/alarm-held-mail.ts";
import { feedFact } from "../../../stacks/nest/alarm-letter-readings.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

const MINUTE = 60_000;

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

const idOf = (index: number) => `3mxcx45mn7se${"234567"[index]}`;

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
