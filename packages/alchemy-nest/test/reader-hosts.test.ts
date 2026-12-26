import { it } from "@effect/vitest";
import { ByteSize, DateTime, Effect, FileSystem, Option, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { collectReaderHeartbeats } from "../../../stacks/nest/alarm-collector.ts";
import { READER_HOST_DARK_MS } from "../../../stacks/nest/alarm-reader-hosts.ts";
import { observeAlarms } from "../../../stacks/nest/alarm-sources.ts";
import {
  quietMailNames,
  rememberMailTargets,
} from "../../../stacks/nest/alarm-stranded.ts";
import { mergeWakeTargets } from "../../../stacks/nest/alarm-wakes.ts";
import { watchSources } from "../../../stacks/nest/alarm-watched.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { healthy, MINUTE, recorder, settings } from "./maintenance-fixtures.ts";
import { epoch, integer } from "./nest-rule-generators.ts";

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const beatLine = (name: string, now: number) =>
  JSON.stringify({
    alive: true,
    kind: "beat",
    text: JSON.stringify({
      lastConsumeOk: iso(now),
      lastError: null,
      leaseHeldSince: null,
      name,
      pid: 1,
      startedAt: iso(now),
      state: "Live",
      updatedAt: iso(now),
    }),
  });

it.effect.prop(
  "a host's file counts as a reading only while it is a plain file of at most 16 MB, written in the last five minutes and not more than one ahead of the clock, with a time of its own at most ten minutes off",
  {
    age: Schema.Union([
      Schema.Literals([-60_001, -60_000, 0, 300_000, 300_001]),
      integer(-600_000, 600_000),
    ]),
    count: integer(0, 5),
    lag: Schema.Literals([-600_001, -600_000, 0, 600_000, 600_001]),
    now: epoch,
    size: Schema.Literals([1, 16 * 1024 * 1024, 16 * 1024 * 1024 + 1]),
    stamped: Schema.Boolean,
    type: Schema.Literals(["File", "Directory", "SymbolicLink", "FIFO"]),
  },
  ({ age, count, lag, now, size, stamped, type }) =>
    Effect.gen(function* proveFile() {
      yield* TestClock.setTime(now);

      const names = Array.from(
        { length: count },
        (_, index) => `desk-${index}`
      );

      const reading = yield* collectReaderHeartbeats({
        file: "/fixture/host-a.jsonl",
        host: "host-a",
      }).pipe(
        Effect.option,
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("a file needs no command"))
        ),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () =>
              Effect.succeed(
                [
                  JSON.stringify({ kind: "now", now: now - lag }),
                  ...names.map((name) => beatLine(name, now)),
                  "",
                ].join("\n")
              ),
            stat: () =>
              Effect.succeed({
                atime: Option.none(),
                birthtime: Option.none(),
                blksize: Option.none(),
                blocks: Option.none(),
                dev: 1n,
                gid: Option.none(),
                ino: Option.none(),
                mode: 0o640,
                mtime: stamped
                  ? Option.some(DateTime.toDate(DateTime.makeUnsafe(now - age)))
                  : Option.none(),
                nlink: Option.none(),
                rdev: Option.none(),
                size: ByteSize.bytes(size),
                type,
                uid: Option.none(),
              }),
          })
        )
      );

      expect(
        reading.pipe(
          Option.map(({ targets }) =>
            targets.map(({ host, name }) => `${name} ${host}`)
          )
        )
      ).toEqual(
        stamped &&
          type === "File" &&
          size <= 16 * 1024 * 1024 &&
          age >= -60_000 &&
          age <= 300_000 &&
          Math.abs(lag) <= 600_000
          ? Option.some(names.map((name) => `${name} host-a`))
          : Option.none()
      );
    }),
  { arbitrary: { runs: 2000 } }
);

const ReaderState = Schema.Literals([
  "fine",
  "gone",
  "stuck",
  "unchecked",
  "other-holder",
  "lapsed",
  "no-mail",
  "fresh-mail",
  "no-owner",
]);

const Host = Schema.Struct({
  read: Schema.Boolean,
  readers: Schema.Tuple([ReaderState, ReaderState]),
});

const Step = Schema.Struct({
  hosts: Schema.Tuple([Host, Host, Host]),
  minutes: Schema.Literals([1, 60, 120]),
  ownerLive: Schema.Boolean,
  unnamed: Schema.Boolean,
});

const places = (step: typeof Step.Type) =>
  step.hosts.flatMap(({ read, readers }, index) =>
    readers.map((state, place) => ({
      host: `host-${index}`,
      name: `reader-${index}${place}`,
      read,
      state,
    }))
  );

const isStuck = (state: typeof ReaderState.Type) =>
  state === "stuck" || state === "no-owner";

const learn = (known: Set<string>, step: typeof Step.Type) => {
  for (const { name, read, state } of places(step)) {
    if (read && isStuck(state)) {
      known.add(name);
    } else if (read && state !== "unchecked") {
      known.delete(name);
    }
  }
};

const mailbox = (state: typeof ReaderState.Type, now: number) => ({
  complete: true,
  lastAck: null,
  lease: {
    expiresAt: state === "lapsed" ? now : now + MINUTE,
    generation: 1,
    holder: state === "other-holder" ? "other" : "session",
    pane: null,
  },
  ...(state === "no-mail"
    ? undefined
    : {
        oldestUndeliveredAt: now - (state === "fresh-mail" ? 5 : 6) * MINUTE,
      }),
  oldestWake: null,
  quietUnacked: 0,
  retired: false,
});

const factsOf = (step: typeof Step.Type, now: number) => {
  const seen = places(step).filter(
    ({ read, state }) => read && state !== "gone"
  );

  return {
    ...healthy,
    readers: {
      complete: step.hosts.every(({ read }) => read),
      hosts: step.hosts.map(({ read }, index) => ({
        host: `host-${index}`,
        read,
      })),
      seen: [
        ...seen.map(({ host, name, state }) => ({
          host,
          idleSeconds: 400,
          lastError: null,
          name,
          owner: state === "no-owner" ? null : "owner-a",
          session: "session",
          state: "Live" as const,
          verdict: state === "fine" ? ("running" as const) : ("stuck" as const),
        })),
        ...(step.unnamed
          ? [
              {
                host: "host-0",
                idleSeconds: 400,
                lastError: null,
                name: "pi-01a2b3c4",
                owner: null,
                session: "session",
                state: "Live" as const,
                verdict: "stuck" as const,
              },
            ]
          : []),
      ],
    },
    readersLeasedOnly: true as const,
    wakes: [
      ...seen.map(({ name, state }) => ({
        health: state === "unchecked" ? null : mailbox(state, now),
        name,
        owner: "owner-a",
        retired: false,
      })),
      {
        health: mailbox(step.ownerLive ? "no-mail" : "lapsed", now),
        name: "owner-a",
        owner: "owner-a",
        retired: false,
      },
      {
        health: mailbox("stuck", now),
        name: "pi-01a2b3c4",
        owner: null,
        retired: false,
      },
    ],
  };
};

it.effect.prop(
  "only a reader that holds its mailbox while mail has waited over five minutes is stuck, a session that never got a name is left out, an owner hears of its reader only with a live reader of its own, and the alarm clears only once every reader it knew of was checked again; with no host read it is unknown, and each host keeps the time of its last reading",
  { steps: Schema.NonEmptyArray(Step) },
  ({ steps }) =>
    Effect.gen(function* proveModel() {
      const output = recorder();
      const known = new Set<string>();
      const lastRead = new Map<string, number>();
      let journal = emptyJournal;
      let last: number | null = null;
      let now = 1_800_000_000_000;

      for (const step of steps) {
        const before = output.sent.length;
        now += step.minutes * MINUTE;

        const facts = factsOf(step, now);
        const anyRead = step.hosts.some(({ read }) => read);

        const reading = observeAlarms(journal.sources, facts, now).readings[
          "readers.stuck"
        ];

        journal = yield* alarmCycle(
          journal,
          facts,
          now,
          { ...settings, owners: { readers: "desk-invalid" } },
          output.ports
        );

        learn(known, step);

        for (const { host, read } of facts.readers.hosts) {
          if (read || !lastRead.has(host)) {
            lastRead.set(host, now);
          }

          expect(journal.sources.readerHosts?.[host]?.readAt).toBe(
            lastRead.get(host)
          );
        }

        if (!anyRead) {
          expect(reading.status).toBe("unknown");
        }

        const stuck = places(step).filter(
          ({ read, state }) => read && isStuck(state)
        );

        const expected: string[] = [];

        if (stuck.length > 0 && (last === null || now - last >= 120 * MINUTE)) {
          last = now;
          expected.push(
            "fire desk-invalid",
            ...(step.ownerLive && stuck.some(({ state }) => state === "stuck")
              ? ["fire owner-a"]
              : [])
          );
        } else if (last !== null && known.size === 0 && anyRead) {
          last = null;
          expected.push("clear desk-invalid");
        }

        const sent = output.sent
          .slice(before)
          .filter(({ key }) => key === "readers.stuck");

        expect(
          sent
            .flatMap(({ recipients, text }) =>
              recipients.map(
                (name) => `${text.startsWith("🚨") ? "fire" : "clear"} ${name}`
              )
            )
            .toSorted()
        ).toEqual(expected.toSorted());

        for (const { text } of sent.filter((item) =>
          item.text.startsWith("🚨")
        )) {
          expect(text.match(/reader-\d+|pi-\w+/gu)).toEqual(
            stuck.map(({ name }) => name)
          );
        }
      }
    }),
  { arbitrary: { runs: 400 } }
);

it.prop(
  "a remembered name last seen on a host that can't be read now keeps its waiting-mail alarm; one from a host that was read does not",
  {
    configured: Schema.Boolean,
    host: Schema.Literals(["host-a", "host-b", "elsewhere"]),
    now: epoch,
    readA: Schema.Boolean,
    readB: Schema.Boolean,
  },
  ({ configured, host, now, readA, readB }) => {
    const row = { name: "desk-a", owner: "owner-a" };

    const remembered = rememberMailTargets(
      [],
      [{ ...row, health: null, host, retired: false }]
    );

    const merged = mergeWakeTargets(remembered, configured ? [row] : []) ?? [];

    const quiet = quietMailNames(
      {
        readers: {
          complete: readA && readB,
          hosts: [
            { host: "host-a", read: readA },
            { host: "host-b", read: readB },
          ],
          seen: [],
        },
        wakes: merged.map((target) => ({
          ...target,
          health: mailbox("stuck", now),
          retired: false,
        })),
      },
      now
    );

    const unread =
      (host === "host-a" && !readA) || (host === "host-b" && !readB);

    expect(quiet.has("desk-a")).toBe(!unread);
  }
);

it.prop(
  "with the lease rule on, a remembered name is forgotten once its host was read and no host shows it alive; otherwise it stays",
  {
    leasedOnly: Schema.Boolean,
    now: epoch,
    readA: Schema.Boolean,
    rows: Schema.Array(
      Schema.Struct({
        alive: Schema.Boolean,
        host: Schema.Literals(["host-a", "host-b", "nowhere"]),
      })
    ).check(Schema.isMaxLength(6)),
  },
  ({ leasedOnly, now, readA, rows }) => {
    const { sources } = observeAlarms(
      {
        ...emptyJournal.sources,
        wakeTargets: rows.map(({ host }, index) => ({
          ...(host === "nowhere" ? undefined : { host }),
          name: `row-${index}`,
          owner: null,
        })),
      },
      {
        ...healthy,
        readers: {
          complete: readA,
          hosts: [
            { host: "host-a", read: readA },
            { host: "host-b", read: true },
          ],
          seen: rows.flatMap(({ alive }, index) =>
            alive
              ? [
                  {
                    host: "host-b",
                    idleSeconds: 0,
                    lastError: null,
                    name: `row-${index}`,
                    owner: null,
                    state: "Live",
                    verdict: "running" as const,
                  },
                ]
              : []
          ),
        },
        ...(leasedOnly ? { readersLeasedOnly: true as const } : undefined),
        wakes: null,
      },
      now
    );

    expect((sources.wakeTargets ?? []).map(({ name }) => name)).toEqual(
      rows.flatMap(({ alive, host }, index) =>
        leasedOnly &&
        !alive &&
        (host === "host-b" || (host === "host-a" && readA))
          ? []
          : [`row-${index}`]
      )
    );
  }
);

it.prop(
  "a host with no reading for a day is named in alarm.unwatched, and only that host",
  {
    ages: Schema.Tuple([
      Schema.Union([
        Schema.Literals([READER_HOST_DARK_MS - 1, READER_HOST_DARK_MS]),
        integer(0, 2 * READER_HOST_DARK_MS),
      ]),
      integer(0, 2 * READER_HOST_DARK_MS),
    ]),
    now: epoch,
    set: Schema.Boolean,
  },
  ({ ages, now, set }) => {
    const { readings } = watchSources(
      {
        readerHosts: Object.fromEntries(
          ages.map((age, index) => [
            `host-${index}`,
            { readAt: now - age, stuck: [] },
          ])
        ),
        sources: { readerHeartbeats: set ? "set" : "off" },
      },
      { "readers.crowd": { status: "ok" } },
      undefined,
      now
    );

    const dark = ages.flatMap((age, index) =>
      set && age >= READER_HOST_DARK_MS ? [`host-${index}`] : []
    );

    const reading = readings["alarm.unwatched"];

    expect(
      reading?.status === "firing"
        ? (reading.evidence.match(/host-\d/gu) ?? [])
        : []
    ).toEqual(dark);
  }
);
