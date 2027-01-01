import { it } from "@effect/vitest";
import { Effect, Schema, Struct } from "effect";
import { expect } from "vitest";

import {
  alarmKeys,
  AlarmReading,
  SystemdAlarmSettings,
} from "../../../stacks/nest/alarm-config.ts";
import type { AlarmReadingValue } from "../../../stacks/nest/alarm-config.ts";
import {
  DARK_CLEAR_MS,
  DARK_LIMIT_MS,
  DARK_STEP_MS,
  sourceStatuses,
  watchedAlarms,
  watchSources,
} from "../../../stacks/nest/alarm-watched.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
} from "../../../stacks/nest/alarm.ts";
import { healthy, recorder, settings } from "./maintenance-fixtures.ts";
import { epoch, integer } from "./nest-rule-generators.ts";

const files = { alarmFile: "/fixture/alarm", receipt: "/fixture/receipt" };

const configured = {
  cacheHealth: "/fixture/cache.jsonl",
  clientVersions: "/fixture/clients.json",
  frontDeskRelay: { unit: "relay.service" },
  hostedTarget: { name: "hosted-a", owner: "owner-a" },
  instances: [
    { name: "instance-a", owner: "owner-a", versionUrl: "https://a.invalid" },
  ],
  mailboxFeed: true,
  readerHeartbeats: [
    { dir: "/fixture/readers", host: "host-a" },
    { file: "/fixture/host-b.jsonl", host: "host-b" },
  ],
  recallCanary: files,
  restoreDrillReceipt: "/fixture/drill.jsonl",
  sessionsBackup: files,
  wakeOnMail: [{ name: "desk-a" }],
  wakeTargets: [{ name: "phone-a", owner: "owner-a" }],
};

const alarmsOf = {
  cacheHealth: ["cache.rewrites"],
  clientVersions: ["client.drift"],
  frontDeskRelay: ["relay.front-desk"],
  hostedTarget: ["hosted.unsettled/hosted-a"],
  instances: ["instance.down"],
  mailboxFeed: ["letters.skipped", "store.rewound"],
  readerHeartbeats: [
    "readers.crowd",
    "readers.stuck",
    "mail.owner/mailbox-a",
    "mail.stranded/mailbox-a",
  ],
  recallCanary: ["recall.flowing-canary"],
  restoreDrillReceipt: ["backup.restore-drill"],
  sessionsBackup: ["backup.sessions-index"],
  wakeOnMail: ["mail.wake/desk-a"],
  wakeTargets: ["reader.absent/phone-a"],
} as const;

const sources = Struct.keys(configured);

const Choice = Schema.Literals(["set", "empty", "off", "missing", "both"]);

const Choices = Schema.Struct({
  cacheHealth: Choice,
  clientVersions: Choice,
  frontDeskRelay: Choice,
  hostedTarget: Choice,
  instances: Choice,
  mailboxFeed: Choice,
  readerHeartbeats: Choice,
  recallCanary: Choice,
  restoreDrillReceipt: Choice,
  sessionsBackup: Choice,
  wakeOnMail: Choice,
  wakeTargets: Choice,
});

type ChoicesValue = typeof Choices.Type;

const lists = new Set(["instances", "wakeOnMail", "wakeTargets"]);

const settingsOf = (choices: ChoicesValue, off: Record<string, string> = {}) =>
  Schema.decodeUnknownSync(SystemdAlarmSettings)({
    ...Struct.omit(settings, ["instances", "launchd", "page"]),
    owners: { ...settings.owners, readers: settings.musterDesk },
    ...Object.fromEntries(
      sources.flatMap((source) => {
        if (choices[source] === "set" || choices[source] === "both") {
          return [[source, configured[source]]];
        }

        return choices[source] === "empty" && lists.has(source)
          ? [[source, []]]
          : [];
      })
    ),
    off: {
      ...off,
      ...Object.fromEntries(
        sources
          .filter((source) => ["both", "off"].includes(choices[source]))
          .map((source) => [source, "not on this host"])
      ),
    },
    systemd: {
      errorLog: "/fixture/err",
      node: "/fixture/node",
      outputLog: "/fixture/out",
      path: "/fixture/bin",
      source: "/fixture",
      unit: "alarm.service",
    },
  });

const required = {
  "backup.run": { status: "ok" },
  "celld.down": { status: "ok" },
  "celld.restarted": { status: "ok" },
  "doctor.unavailable": { status: "ok" },
  "filer.slots": { status: "ok" },
  "issuer.broken": { status: "ok" },
  "ship.churn": { status: "ok" },
  "ship.failed": { status: "ok" },
} as const;

it.prop(
  "an alarm whose source is not set up never reads ok, and exactly the sources with no written reason are named at once",
  [Choices, AlarmReading, epoch],
  ([choices, raw, now]) => {
    const readings = {
      ...required,
      ...Object.fromEntries(
        sources.flatMap((source) =>
          alarmsOf[source].map((alarm) => [alarm, raw] as const)
        )
      ),
    };

    const result = watchSources(
      { sources: sourceStatuses(settingsOf(choices)) },
      readings,
      undefined,
      now
    ).readings;

    const found = new Map(Object.entries(result));
    const missing: string[] = [];

    for (const source of sources) {
      const choice = choices[source];
      const set = choice === "set" || choice === "both";
      const named = choice === "missing" || choice === "empty";

      if (named) {
        missing.push(source);
      }

      for (const alarm of alarmsOf[source]) {
        expect(found.get(alarm)).toEqual(
          set || source === "wakeOnMail"
            ? raw
            : { status: choice === "off" ? "off" : "unknown" }
        );
      }
    }

    const watch = found.get("alarm.unwatched");

    if (missing.length === 0) {
      expect(watch).toEqual({ status: "ok" });

      return;
    }

    expect(watch).toMatchObject({ severity: "warn", status: "firing" });

    const evidence = watch?.status === "firing" ? watch.evidence : "";

    for (const source of sources) {
      expect(evidence.includes(`${source} (`)).toBe(missing.includes(source));
    }
  }
);

const everySource = Schema.decodeUnknownSync(Choices)(
  Object.fromEntries(sources.map((source) => [source, "off"]))
);

const quiet = settingsOf(everySource);

const watching = { ...healthy, sources: sourceStatuses(quiet) };

const minutes = (count: number) => count * 60_000;

const tick = 10;

const hours = (count: number) => minutes(count * 60);

const journalText = Schema.fromJsonString(AlarmJournal);

const replay = Effect.fn("replay")(function* replay(
  start: number,
  dark: readonly boolean[],
  gaps: ReadonlyMap<number, number> = new Map()
) {
  const output = recorder();
  const fires: number[] = [];
  const named: boolean[] = [];

  const owned = {
    ...quiet,
    owners: { ...quiet.owners, "alarm.unwatched": "keeper" as const },
  };

  let journal = emptyJournal;
  let now = start;

  for (const [index, unread] of dark.entries()) {
    now += minutes(tick) + (gaps.get(index) ?? 0);
    const before = output.sent.length;

    journal = yield* alarmCycle(
      yield* Schema.encodeEffect(journalText)(journal).pipe(
        Effect.flatMap(Schema.decodeEffect(journalText))
      ),
      {
        ...watching,
        backupRun: { status: "ok" },
        entered: 1,
        slots: unread ? null : { free: 100, max: 100 },
      },
      now,
      owned,
      output.ports
    );

    const sent = output.sent
      .slice(before)
      .filter(({ key }) => key === "alarm.unwatched");

    for (const { recipients, text } of sent) {
      expect(recipients).toEqual(["keeper"]);

      if (text.startsWith("🚨")) {
        expect(text).toContain("storage (filer.slots)");
        fires.push(now);
      }
    }

    named.push(journal.alarms["alarm.unwatched"]?.value === "firing");
  }

  return { fires, named };
});

const steps = (span: number) => Math.ceil(span / minutes(tick));

const repeat = (count: number, value: boolean) =>
  Array.from({ length: count }, () => value);

it.effect.prop(
  "a source that stops answering is reported after a day, once a day, across restarts, and clears after a day of answers",
  [epoch, integer(0, 60), integer(0, 40)],
  ([start, before, extra]) =>
    Effect.gen(function* silent() {
      const lead = before + 1;
      const limit = steps(DARK_LIMIT_MS);
      const down = 2 * limit + extra;
      const back = 2 * steps(DARK_CLEAR_MS);

      const { fires, named } = yield* replay(start, [
        ...repeat(lead, false),
        ...repeat(down, true),
        ...repeat(back, false),
      ]);

      expect(named.indexOf(true)).toBe(lead + limit - 1);
      expect(named.slice(lead + limit - 1, lead + down)).not.toContain(false);
      expect(named.at(-1)).toBe(false);
      expect(fires.slice(0, 2)).toEqual([
        start + minutes(tick) * (lead + limit),
        start + minutes(tick) * (lead + 2 * limit),
      ]);
      expect(fires.length).toBeLessThanOrEqual(3);
    }),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a source that is silent half the time is reported, one that is silent a third of the time is not, and no pattern sends more than two reports in a day",
  [epoch, integer(1, 12), integer(1, 24)],
  ([start, seen, unread]) =>
    Effect.gen(function* flapping() {
      const cycle = [...repeat(unread, true), ...repeat(seen, false)];
      const span = steps(hours(24 * 6));

      const { fires, named } = yield* replay(
        start,
        Array.from(
          { length: span },
          (_, index) => cycle[index % cycle.length] === true
        )
      );

      if (2 * unread <= seen) {
        expect(named).not.toContain(true);
      }

      if (unread >= seen) {
        expect(named).toContain(true);
      }

      for (const at of fires) {
        expect(
          fires.filter((other) => other >= at && other < at + hours(24)).length
        ).toBeLessThanOrEqual(2);
      }
    }),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "time the alarm itself was not running does not count as silence",
  [epoch, integer(1, 100), integer(1, 60)],
  ([start, at, away]) =>
    Effect.gen(function* absent() {
      const limit = steps(DARK_LIMIT_MS);

      const { named } = yield* replay(
        start,
        repeat(limit + 1, true),
        new Map([[at, hours(away)]])
      );

      expect(named.indexOf(true)).toBe(limit);
    }),
  { arbitrary: { runs: 6 } }
);

const Mailboxes = Schema.Struct({
  read: integer(0, 30),
  unanswered: integer(0, 30),
  unread: integer(0, 30),
});

it.prop(
  "unreadable mailboxes are counted in one line, only when they are most of all mailboxes, counting those a cut check never reached",
  [Mailboxes, epoch],
  ([{ read, unanswered, unread }, now]) => {
    const readings = {
      ...required,
      ...Object.fromEntries(
        Array.from({ length: read + unread }, (_, index) => [
          `mail.owner/mailbox-${index}`,
          { status: index < unread ? ("unknown" as const) : ("ok" as const) },
        ])
      ),
    };

    const total = read + unread + unanswered;

    const result = watchSources(
      {
        sources: sourceStatuses(quiet),
        ...(unanswered === 0
          ? undefined
          : { wakesCut: { answered: read, total } }),
      },
      readings,
      {
        at: now - DARK_STEP_MS,
        dark: { directory: DARK_LIMIT_MS - DARK_STEP_MS },
        named: [],
        told: [],
      },
      now
    ).readings["alarm.unwatched"];

    expect(result).toEqual(
      unread + unanswered > read
        ? {
            evidence: `No reading for most of the last day: directory (${unread + unanswered} of ${total} mailboxes unreadable)`,
            severity: "warn",
            status: "firing",
          }
        : { status: "ok" }
    );
  }
);

it.effect.prop(
  "a source that falls silent while another is already reported gets its own message as soon as it is named",
  [epoch, integer(1, 200)],
  ([start, lead]) =>
    Effect.gen(function* second() {
      const output = recorder();
      const limit = steps(DARK_LIMIT_MS);

      const unwatched = {
        ...watching.sources,
        cacheHealth: "missing" as const,
      };

      const sent: number[] = [];

      let journal = emptyJournal;

      for (let index = 1; index <= lead + limit + 3; index += 1) {
        const before = output.sent.length;

        journal = yield* alarmCycle(
          journal,
          {
            ...watching,
            backupRun: { status: "ok" },
            entered: 1,
            slots: index > lead ? null : { free: 100, max: 100 },
            sources: unwatched,
          },
          start + minutes(tick) * index,
          quiet,
          output.ports
        );

        for (const { key, text } of output.sent.slice(before)) {
          if (key === "alarm.unwatched") {
            sent.push(index);
            expect(text.includes("storage (filer.slots)")).toBe(
              index >= lead + limit
            );
          }
        }
      }

      const repeats = Array.from(
        { length: Math.ceil((lead + limit - 1) / limit) },
        (_, day) => 1 + day * limit
      );

      expect(sent).toEqual([...repeats, lead + limit]);
    }),
  { arbitrary: { runs: 8 } }
);

const Past = Schema.Struct({
  hours: integer(0, 24),
  source: Schema.Literals([...sources, "retired-source", "directory"]),
  told: Schema.Boolean,
});

it.prop(
  "a source that is switched off or taken out of the list stops being named at once, and no source is listed twice",
  [Choices, Schema.Array(Past), epoch],
  ([choices, past, now]) => {
    const names = past.map(({ source }) => source);

    const { history, readings, untold } = watchSources(
      { sources: sourceStatuses(settingsOf(choices)) },
      required,
      {
        at: now,
        dark: Object.fromEntries(
          past.map(({ hours: count, source }) => [source, hours(count)])
        ),
        named: names,
        told: past.flatMap(({ source, told }) => (told ? [source] : [])),
      },
      now
    );

    const watch = readings["alarm.unwatched"];
    const evidence = watch?.status === "firing" ? watch.evidence : "";

    expect(watch?.status === "firing").toBe(evidence.length > 0);
    expect(evidence).not.toContain("retired-source");

    for (const name of history?.told ?? []) {
      expect(evidence).toContain(`${name} (`);
    }

    for (const source of sources) {
      const listed = evidence.split(`${source} (`).length - 1;

      expect(listed).toBeLessThanOrEqual(choices[source] === "off" ? 0 : 1);
      expect(untold.includes(source)).toBe(
        listed === 1 && history?.told.includes(source) === false
      );
    }
  }
);

it.prop(
  "a silent source names the readings that are unknown",
  [Schema.NonEmptyArray(Schema.Boolean), epoch],
  ([desks, now]) => {
    const set = settingsOf({ ...everySource, wakeOnMail: "set" });

    const watch = watchSources(
      { sources: sourceStatuses(set) },
      {
        ...required,
        ...Object.fromEntries(
          desks.map((unread, index) => [
            `mail.wake/desk-${index}`,
            { status: unread ? ("unknown" as const) : ("ok" as const) },
          ])
        ),
      },
      {
        at: now,
        dark: { wakeOnMail: DARK_LIMIT_MS },
        named: ["wakeOnMail"],
        told: [],
      },
      now
    ).readings["alarm.unwatched"];

    const evidence = watch?.status === "firing" ? watch.evidence : "";

    const unread = desks.flatMap((silent, index) =>
      silent ? [`mail.wake/desk-${index}`] : []
    );

    const listed = evidence.match(/mail\.wake\/desk-\d+/gu) ?? [];

    expect(listed).toEqual(unread.slice(0, 5));
    expect(evidence.includes(`and ${unread.length - 5} more`)).toBe(
      unread.length > 5
    );
  }
);

it("every alarm belongs to a source, or is on this short list of alarms that watch the watching", () => {
  const perName = [
    "hosted.unsettled/",
    "mail.owner/",
    "mail.stranded/",
    "mail.wake/",
    "reader.absent/",
  ];

  expect([...watchedAlarms].toSorted()).toEqual(
    [
      ...alarmKeys.filter(
        (key) =>
          !["alarm.unwatched", "digest.fail", "wake.unacked"].includes(key)
      ),
      ...perName,
    ].toSorted()
  );
});

const Status = Schema.Literals(["ok", "unknown", "firing"]);

const readingOf = (status: typeof Status.Type): AlarmReadingValue =>
  status === "firing"
    ? { evidence: "fixture", severity: "warn", status }
    : { status };

it.prop(
  "a set source counts as silent when it gives no reading or any unknown one, and a reader crowd that hides the stuck list does not",
  [Schema.Array(Status), Status, Status, epoch],
  ([statuses, crowd, stuck, now]) => {
    const readings = {
      ...required,
      ...Object.fromEntries(
        statuses.map((status, index) => [
          `reader.absent/phone-${index}`,
          readingOf(status),
        ])
      ),
      "readers.crowd": readingOf(crowd),
      "readers.stuck": readingOf(stuck),
    };

    const set = settingsOf({
      ...everySource,
      readerHeartbeats: "set",
      wakeTargets: "set",
    });

    const { dark } = {
      ...watchSources(
        { sources: sourceStatuses(set) },
        readings,
        undefined,
        now
      ).history,
    };

    expect(Object.keys(dark ?? {}).toSorted()).toEqual([
      ...(crowd === "unknown" ? ["readerHeartbeats"] : []),
      ...(statuses.length === 0 || statuses.includes("unknown")
        ? ["wakeTargets"]
        : []),
    ]);
  }
);
