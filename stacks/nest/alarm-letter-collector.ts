import {
  Clock,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Schema,
} from "effect";

import type { DeskWakeSighting } from "./alarm-desk-wake.ts";
import { checkFeed, readRestartPage } from "./alarm-feed.ts";
import type { FeedPort } from "./alarm-feed.ts";
import { feedFact, recoveryStatus } from "./alarm-letter-readings.ts";
import {
  Resume,
  FeedNotes,
  OVERTAKEN_MS,
  waitingMailboxes,
} from "./alarm-letters.ts";
import type { Answer, FeedNotesValue } from "./alarm-letters.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import { AlarmJournal, emptyJournal } from "./alarm.ts";
import type { AlarmJournalValue } from "./alarm.ts";
import { notificationDids } from "./ship-notify.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

const NOTES_AGE_MS = 900_000;

const ASK_LIMIT = "3 seconds";

const RETIRED_LIMIT = "5 seconds";

const NotesJson = Schema.fromJsonString(FeedNotes);

const notesFile = (config: StageConfigValue) =>
  `${config.runtime.RAT_KING_STATE_DIR}/mailbox-feed.json`;

const gapFile = (config: StageConfigValue) =>
  `${config.runtime.RAT_KING_STATE_DIR}/traffic-gaps.json`;

const readNotes = Effect.fn("Alarm.readFeedNotes")(function* readNotes(
  config: StageConfigValue
) {
  const fs = yield* FileSystem.FileSystem;

  const file = (yield* fs.exists(gapFile(config)))
    ? gapFile(config)
    : notesFile(config);

  return (yield* fs.exists(file))
    ? Option.some(
        yield* Schema.decodeEffect(NotesJson)(yield* fs.readFileString(file))
      )
    : Option.none<FeedNotesValue>();
});

const savePrivate = Effect.fn("Alarm.saveFeedRecord")(function* savePrivate(
  config: StageConfigValue,
  file: string,
  text: string
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = config.runtime.RAT_KING_STATE_DIR;
  const temp = yield* fs.makeTempFileScoped({ directory, prefix: ".traffic-" });
  yield* fs.chmod(temp, 0o600);
  const handle = yield* fs.open(temp, { flag: "w", noFollow: true });
  yield* handle.writeAll(new TextEncoder().encode(text));
  yield* handle.sync;
  yield* fs.rename(temp, file);
  const parent = yield* fs.open(directory, { flag: "r" });
  yield* parent.sync;
}, Effect.scoped);

const trafficFailure = () =>
  new FleetError({
    reason: "Traffic outbox unavailable; keep the prior warning receipts",
  });

export const trafficOutbox = (config: StageConfigValue) => {
  const path = `${config.runtime.RAT_KING_STATE_DIR}/traffic-warnings.json`;
  const codec = Schema.fromJsonString(AlarmJournal);

  return {
    load: Effect.gen(function* readTrafficOutbox() {
      const fs = yield* FileSystem.FileSystem;

      if (!(yield* fs.exists(path))) {
        return emptyJournal;
      }

      return yield* Schema.decodeEffect(codec)(yield* fs.readFileString(path));
    }).pipe(Effect.mapError(trafficFailure)),
    save: (journal: AlarmJournalValue) =>
      Schema.encodeEffect(codec)(journal).pipe(
        Effect.flatMap((text) => savePrivate(config, path, text)),
        Effect.mapError(trafficFailure)
      ),
  };
};

const receipt = (config: StageConfigValue, id: string) =>
  `${gapFile(config)}.ack-${id}`;

export const acknowledgeGap = Effect.fn("Alarm.acknowledgeGap")(
  function* acknowledgeGap(config: StageConfigValue, flags: readonly string[]) {
    const [id] = flags;

    if (flags.length !== 1 || id === undefined || !/^\d+-\d+$/u.test(id)) {
      return yield* new FleetError({
        reason: "Expected alarm-ack-gap <gap ID from digest>",
      });
    }

    const notes = yield* readNotes(config);

    if (
      Option.isNone(notes) ||
      notes.value.gaps?.some((gap) => gap.id === id) !== true
    ) {
      return yield* new FleetError({
        reason: "No such recorded Traffic gap. Check the latest digest.",
      });
    }

    yield* savePrivate(config, receipt(config, id), id);

    return yield* Console.log(
      `Acknowledged Traffic gap ${id}. Checkpoint unchanged.`
    );
  }
);

const resumePath = (config: StageConfigValue, id: string) =>
  `${gapFile(config)}.resume-${id}`;

const ResumeJson = Schema.fromJsonString(Resume);

export const resumeGap = Effect.fn("Alarm.resumeGap")(function* resumeGap(
  config: StageConfigValue,
  flags: readonly string[]
) {
  const notes = Option.getOrUndefined(yield* readNotes(config));
  const incidents = notes?.gaps ?? [];
  const gap = incidents.at(-1);

  const stopped =
    gap !== undefined && gap.reason !== "expired" && gap.restart === undefined;

  if (flags.length === 0) {
    yield* Console.log(JSON.stringify({ incidents }));

    if (!stopped) {
      return yield* Console.log("No stopped Traffic reader.");
    }
  }

  if (!stopped) {
    return yield* new FleetError({
      reason: "No stopped Traffic reader. Check the latest digest.",
    });
  }

  yield* Console.log(
    JSON.stringify({
      checkpoint: notes?.recent.at(-1)?.seq ?? notes?.floor ?? 0,
      gap,
    })
  );

  if (flags.length === 0) {
    return yield* Console.log(
      "Verify the log and bounds, then run alarm-resume-gap <gap ID> to restart. Without a window the reader checks its saved step or reads from the beginning."
    );
  }

  const uid = process.getuid?.();

  if (flags.length !== 1 || flags[0] !== gap.id || uid === undefined) {
    return yield* new FleetError({
      reason:
        "Expected alarm-resume-gap <current stopped gap ID> from a local user",
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = resumePath(config, gap.id);

  if (yield* fs.exists(path)) {
    return yield* new FleetError({
      reason: "Restart already requested. Check the next alarm pass.",
    });
  }

  const entry = {
    at: yield* Clock.currentTimeMillis,
    by: `uid:${uid}`,
    id: gap.id,
  };

  yield* savePrivate(
    config,
    path,
    yield* Schema.encodeEffect(ResumeJson)(entry)
  );

  return yield* Console.log(
    `Requested Traffic restart for ${gap.id} by ${entry.by}.`
  );
});

const authorizedNotes = Effect.fn("Alarm.authorizedNotes")(
  function* authorizedNotes(
    config: StageConfigValue,
    notes: FeedNotesValue | undefined
  ) {
    const last = notes?.gaps?.at(-1);

    if (
      !notes?.gaps ||
      !last ||
      last.reason === "expired" ||
      last.restart !== undefined ||
      last.resume !== undefined
    ) {
      return notes;
    }

    const path = resumePath(config, last.id);
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(path))) {
      return notes;
    }

    const resume = yield* Schema.decodeEffect(ResumeJson)(
      yield* fs.readFileString(path)
    );

    return resume.id === last.id
      ? { ...notes, gaps: [...notes.gaps.slice(0, -1), { ...last, resume }] }
      : notes;
  }
);

const factOf = (config: StageConfigValue, notes: FeedNotesValue) =>
  notificationDids(config.alarm?.notify.directory ?? "").pipe(
    Effect.orElseSucceed(() => new Map<string, string>()),
    Effect.map((dids) =>
      feedFact(notes, new Map([...dids].map(([name, did]) => [did, name])))
    )
  );

const digestStatus = (notes: FeedNotesValue, now: number) => {
  const last = notes.gaps?.at(-1);

  const incomplete =
    last !== undefined &&
    (last.restart === undefined ||
      notes.behind ||
      notes.doubt ||
      (notes.recent.at(-1)?.seq ?? notes.floor ?? 0) < last.restart.high);

  let status: string | undefined;

  if (last !== undefined && last.restart === undefined) {
    if (last.reason !== "expired") {
      status =
        last.resume !== undefined && notes.problem === "InvalidCursor"
          ? `stopped at gap ${last.id}; server refused to read from the beginning. Check the log with the desk before trying again`
          : `stopped at gap ${last.id}; inspect with alarm-resume-gap`;
    } else if (last.waitUntil !== undefined && now < last.waitUntil) {
      status = `restart paused until ${DateTime.formatIso(DateTime.makeUnsafe(last.waitUntil))}`;
    }
  }

  return { incomplete, status };
};

const digestNotes = Effect.fn("Alarm.digestNotes")(function* digestNotes(
  config: StageConfigValue,
  notes: FeedNotesValue,
  now: number
) {
  const fs = yield* FileSystem.FileSystem;

  const gaps = [];

  for (const gap of notes.gaps ?? []) {
    const acknowledged = yield* fs.readFileString(receipt(config, gap.id)).pipe(
      Effect.map((id) => id === gap.id),
      Effect.orElseSucceed(() => false)
    );

    if (!acknowledged) {
      gaps.push(gap);
    }
  }

  const stale = now - notes.checked > NOTES_AGE_MS;
  const { incomplete, status } = digestStatus(notes, now);

  if (stale) {
    return gaps.length === 0 && status === undefined && !incomplete
      ? null
      : {
          behind: true,
          doubt: true,
          full: [],
          gaps,
          incomplete,
          letters: [],
          problem: status ?? "No fresh reading",
        };
  }

  const fact = yield* factOf(
    config,
    notes.gaps === undefined ? notes : { ...notes, gaps }
  );

  return {
    ...fact,
    ...(incomplete ? { incomplete } : undefined),
    ...(status === undefined ? undefined : { problem: status }),
  };
});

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
    page: client.feedWindow,
    retired: (mailboxes) => askRetired(mailboxes, healthOf),
  } satisfies FeedPort<unknown, never>;

  const prior = yield* readNotes(config);

  const saved = yield* authorizedNotes(config, Option.getOrUndefined(prior));
  let notes = yield* checkFeed(port, saved);

  if (
    saved?.gaps?.at(-1)?.restart === undefined &&
    notes.gaps?.at(-1)?.restart !== undefined
  ) {
    yield* savePrivate(
      config,
      gapFile(config),
      yield* Schema.encodeEffect(NotesJson)(notes)
    );
    notes = yield* readRestartPage(port, notes);
  }

  const now = yield* Clock.currentTimeMillis;
  const mailboxes = waitingMailboxes(notes, now);
  const asked = mailboxes.at(-1);

  yield* savePrivate(
    config,
    notes.version === 2 ? gapFile(config) : notesFile(config),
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

    const result = yield* checkOnce(config).pipe(
      Effect.tapError(() =>
        Console.error("Mailbox feed check unavailable; input values withheld")
      ),
      Effect.option
    );

    if (Option.isNone(result)) {
      const prior = yield* readNotes(config).pipe(
        Effect.orElseSucceed(() => Option.none<FeedNotesValue>())
      );

      const saved = Option.getOrUndefined(prior);

      return {
        mailboxFeed:
          saved?.gaps === undefined
            ? null
            : {
                ...recoveryStatus(saved),
                behind: true,
                doubt: true,
                full: [],
                gaps: saved.gaps,
                letters: [],
                problem: "Unavailable",
              },
      };
    }

    const { healthOf, mailboxes, notes, now } = result.value;

    yield* logHeld(mailboxes, healthOf, now).pipe(
      Effect.timeoutOption("10 seconds")
    );

    return { mailboxFeed: yield* factOf(config, notes) };
  },
  Effect.scoped
);

export const lastMailboxFeed = Effect.fn("Alarm.lastMailboxFeed")(
  function* lastMailboxFeed(config: StageConfigValue) {
    if (config.alarm?.mailboxFeed !== true) {
      return {};
    }

    const notes = yield* readNotes(config);
    const now = yield* Clock.currentTimeMillis;

    return {
      mailboxFeed: Option.isSome(notes)
        ? yield* digestNotes(config, notes.value, now)
        : null,
    };
  },
  Effect.orElseSucceed(() => ({ mailboxFeed: null }))
);
