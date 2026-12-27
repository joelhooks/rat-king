import { Clock, Console, Effect, FileSystem, Option, Schema } from "effect";

import type { DeskWakeSighting } from "./alarm-desk-wake.ts";
import { checkFeed, feedEnd, startNotes } from "./alarm-feed.ts";
import type { FeedPort } from "./alarm-feed.ts";
import { writeAlarmFile } from "./alarm-heartbeat.ts";
import { feedFact } from "./alarm-letter-readings.ts";
import { FeedNotes, OVERTAKEN_MS, waitingMailboxes } from "./alarm-letters.ts";
import type { Answer, FeedNotesValue } from "./alarm-letters.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import { notificationDids } from "./ship-notify.ts";
import type { StageConfigValue } from "./stage-config.ts";

const NOTES_AGE_MS = 900_000;

const ASK_LIMIT = "3 seconds";

const RETIRED_LIMIT = "5 seconds";

const NotesJson = Schema.fromJsonString(FeedNotes);

const notesFile = (config: StageConfigValue) =>
  `${config.runtime.RAT_KING_STATE_DIR}/mailbox-feed.json`;

const readNotes = Effect.fn("Alarm.readFeedNotes")(function* readNotes(
  config: StageConfigValue
) {
  const fs = yield* FileSystem.FileSystem;
  const file = notesFile(config);

  return (yield* fs.exists(file))
    ? Option.some(
        yield* Schema.decodeEffect(NotesJson)(yield* fs.readFileString(file))
      )
    : Option.none<FeedNotesValue>();
});

const factOf = (config: StageConfigValue, notes: FeedNotesValue) =>
  notificationDids(config.alarm?.notify.directory ?? "").pipe(
    Effect.orElseSucceed(() => new Map<string, string>()),
    Effect.map((dids) =>
      feedFact(notes, new Map([...dids].map(([name, did]) => [did, name])))
    )
  );

const answers = {
  listed: "listed",
  notHere: "missing",
  settled: "settled",
  waiting: "waiting",
} as const;

export const askRetired = Effect.fn("Alarm.askRetired")(function* askRetired(
  mailboxes: readonly string[],
  healthOf: (did: string) => Effect.Effect<DeskWakeSighting["health"]>
) {
  const answered = new Map<string, boolean>();

  yield* Effect.forEach(
    mailboxes,
    (mailbox) =>
      healthOf(mailbox).pipe(
        Effect.tap((health) =>
          Effect.sync(() =>
            health === null
              ? answered
              : answered.set(mailbox, health.retired === true)
          )
        )
      ),
    { concurrency: 8, discard: true }
  ).pipe(Effect.timeoutOption(RETIRED_LIMIT));

  return answered;
});

const checkOnce = Effect.fn("Alarm.checkMailboxFeed")(function* checkOnce(
  config: StageConfigValue
) {
  const { client } = yield* prepareAlarmMail(config, [], "", true);

  const healthOf = (did: string) =>
    client.health(did, "mailbox-feed").pipe(
      Effect.timeout(ASK_LIMIT),
      Effect.orElseSucceed(() => null)
    );

  const port = {
    ask: (letter) =>
      client.letterState(letter).pipe(
        Effect.map((state): Answer => answers[state]),
        Effect.orElseSucceed((): Answer => "unknown")
      ),
    page: client.feed,
    retired: (mailboxes) => askRetired(mailboxes, healthOf),
  } satisfies FeedPort<unknown, never>;

  const prior = yield* readNotes(config);

  const notes = yield* checkFeed(
    port,
    Option.isSome(prior) ? prior.value : startNotes(yield* feedEnd(port))
  );

  const now = yield* Clock.currentTimeMillis;
  const mailboxes = waitingMailboxes(notes, now);
  const asked = mailboxes.at(-1);

  yield* writeAlarmFile(
    notesFile(config),
    yield* Schema.encodeEffect(NotesJson)(
      asked === undefined ? notes : { ...notes, asked }
    )
  );

  return { healthOf, mailboxes, notes, now };
}, Effect.timeout("25 seconds"));

const logHeld = Effect.fn("Alarm.logHeldMail")(function* logHeld(
  mailboxes: readonly string[],
  healthOf: (did: string) => Effect.Effect<DeskWakeSighting["health"]>,
  now: number
) {
  const seen = yield* Effect.forEach(
    mailboxes,
    (mailbox) =>
      healthOf(mailbox).pipe(Effect.map((health) => ({ health, mailbox }))),
    { concurrency: 8 }
  );

  const held = seen.flatMap(({ health, mailbox }) =>
    health !== null &&
    health.lease !== null &&
    health.lease.expiresAt > now &&
    health.oldestUndeliveredAt !== undefined &&
    now - health.oldestUndeliveredAt >= OVERTAKEN_MS
      ? [
          {
            mailbox,
            oldest: health.oldestUndeliveredAt,
            undelivered: health.undelivered,
          },
        ]
      : []
  );

  if (held.length > 0) {
    yield* Console.log(JSON.stringify({ alarm: "mail-held-by-reader", held }));
  }
});

export const checkMailboxFeed = Effect.fn("Alarm.mailboxFeed")(
  function* checkMailboxFeed(config: StageConfigValue) {
    if (config.alarm?.mailboxFeed !== true) {
      return {};
    }

    const { healthOf, mailboxes, notes, now } = yield* checkOnce(config);

    yield* logHeld(mailboxes, healthOf, now).pipe(
      Effect.timeoutOption("10 seconds")
    );

    return { mailboxFeed: yield* factOf(config, notes) };
  },
  Effect.scoped,
  Effect.tapError(() =>
    Console.error("Mailbox feed check unavailable; input values withheld")
  ),
  Effect.orElseSucceed(() => ({ mailboxFeed: null }))
);

export const lastMailboxFeed = Effect.fn("Alarm.lastMailboxFeed")(
  function* lastMailboxFeed(config: StageConfigValue) {
    if (config.alarm?.mailboxFeed !== true) {
      return {};
    }

    const notes = yield* readNotes(config);
    const now = yield* Clock.currentTimeMillis;

    return {
      mailboxFeed:
        Option.isSome(notes) && now - notes.value.checked <= NOTES_AGE_MS
          ? yield* factOf(config, notes.value)
          : null,
    };
  },
  Effect.orElseSucceed(() => ({ mailboxFeed: null }))
);
