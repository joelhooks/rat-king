import { Clock, Effect, Option } from "effect";

import {
  answerHeldReaders,
  trackHeldReaders,
  waitingPair,
} from "./alarm-held-mail.ts";
import type {
  HeldLettersValue,
  HeldMailFacts,
  HeldReadersValue,
} from "./alarm-held-mail.ts";
import type {
  FeedFactValue,
  WaitingLetterValue,
} from "./alarm-letter-readings.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import type { StageConfigValue } from "./stage-config.ts";

type LetterState = "listed" | "notHere" | "settled" | "unknown" | "waiting";

const waitingLetters = Effect.fn("Alarm.waitingLetters")(
  function* waitingLetters(
    { newest, oldest }: NonNullable<FeedFactValue["waiting"]>[string],
    ask: (letter: WaitingLetterValue) => Effect.Effect<LetterState>
  ) {
    const first = yield* ask(newest);

    if (first === "listed") {
      return Option.none<HeldLettersValue | null>();
    }

    if (first === "unknown") {
      return Option.some(null);
    }

    const second = yield* ask(oldest);

    const waiting = [
      ...(second === "waiting" ? [oldest.at] : []),
      ...(first === "waiting" ? [newest.at] : []),
    ];

    const [since] = waiting;

    if (since !== undefined) {
      return Option.some({ newest: waiting.at(-1) ?? since, oldest: since });
    }

    return second === "unknown"
      ? Option.some(null)
      : Option.none<HeldLettersValue | null>();
  }
);

const answerHeldMail = Effect.fn("Alarm.answerHeldMail")(
  function* answerHeldMail(
    config: StageConfigValue,
    mailboxes: readonly (readonly [name: string, did: string])[],
    waiting: NonNullable<FeedFactValue["waiting"]>
  ) {
    const { client } = yield* prepareAlarmMail(config, [], "", true);

    const answers = yield* Effect.forEach(
      mailboxes,
      ([name, did]) => {
        const letters = waiting[did];

        return letters === undefined
          ? Effect.succeed([name, undefined] as const)
          : waitingLetters(letters, (letter) =>
              client
                .letterState(letter)
                .pipe(Effect.orElseSucceed(() => "unknown" as const))
            ).pipe(
              Effect.map(
                (answer) => [name, Option.getOrUndefined(answer)] as const
              )
            );
      },
      { concurrency: 8 }
    );

    return new Map(answers);
  },
  Effect.scoped,
  Effect.timeout("5 seconds")
);

export const askHeldMail = Effect.fn("Alarm.askHeldMail")(function* askHeldMail(
  config: StageConfigValue,
  prior: HeldReadersValue | undefined,
  facts: HeldMailFacts
) {
  if (facts.readersHeldMail === undefined) {
    return {};
  }

  const now = yield* Clock.currentTimeMillis;
  const held = trackHeldReaders(prior ?? [], facts, now);

  const mailboxes = held.flatMap(({ letters, name, seen }) => {
    const wake = (facts.wakes ?? []).find((item) => item.name === name);

    return letters === null &&
      seen === now &&
      wake?.did !== undefined &&
      wake.health !== null &&
      waitingPair(wake.health) === undefined
      ? [[name, wake.did] as const]
      : [];
  });

  const { mailboxFeed: feed } = facts;

  if (
    mailboxes.length === 0 ||
    feed === null ||
    feed === undefined ||
    feed.behind ||
    feed.doubt
  ) {
    return { heldReaders: held };
  }

  const answers = yield* answerHeldMail(
    config,
    mailboxes,
    feed.waiting ?? {}
  ).pipe(
    Effect.orElseSucceed(() => new Map<string, HeldLettersValue | null>())
  );

  return { heldReaders: answerHeldReaders(held, answers) };
});
