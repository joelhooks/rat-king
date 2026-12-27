import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { backupScript } from "../../../stacks/nest/backup-script.ts";
import {
  backupRunway,
  digestFrom,
  DigestJson,
  slotRunway,
  summarize,
} from "../../../stacks/nest/health.ts";
import type { HealthDigest, HealthFacts } from "../../../stacks/nest/health.ts";
import {
  backupNeed,
  backupNights,
  BACKUP_NIGHTS_FLOOR,
  SLOT_DAYS_FLOOR,
  slotDays,
  timeNights,
} from "../../../stacks/nest/runway.ts";
import type { BackupNights } from "../../../stacks/nest/runway.ts";
import { localExec } from "../src/local-exec.ts";
import { day, epoch, gib, integer, minute } from "./nest-rule-generators.ts";

const at = DateTime.makeUnsafe;

const hour = 60 * minute;

const RUN_MS = 7 * hour;

const CHECKED_MS = 2 * minute;

const SLOTS = 4096;

interface Store {
  readonly archive: boolean;
  readonly copyPace?: number;
  readonly free: number;
  readonly freeUse: number;
  readonly need: number;
  readonly needUse: number;
  readonly runPace?: number;
  readonly slotUse: number;
  readonly start: number;
  readonly used: number;
}

const nightAt = (store: Store, now: number) =>
  Math.floor((now - store.start) / day);

const roomAt = (store: Store, now: number) =>
  store.free - Math.round((store.freeUse * (now - store.start)) / day);

const sizeOn = (store: Store, night: number) =>
  store.need + store.needUse * night;

const copyMsOn = ({ copyPace = 0, ...store }: Store, night: number) =>
  Math.round((copyPace * 1000 * sizeOn(store, night)) / gib);

const runMsOn = ({ runPace, ...store }: Store, night: number) =>
  runPace === undefined
    ? RUN_MS
    : Math.round((runPace * 1000 * sizeOn(store, night)) / gib);

const factsAt = (store: Store, now: number, max = SLOTS): HealthFacts => {
  const night = nightAt(store, now);
  const started = store.start + night * day;
  const running = now < started + runMsOn(store, night);
  const staged = running ? sizeOn(store, night) : 0;

  const used =
    store.used + Math.floor((store.slotUse * (now - store.start)) / day);

  return {
    backup: {
      lastRun: {
        endedAt: at(
          running
            ? started - day + runMsOn(store, night - 1)
            : started + runMsOn(store, night)
        ),
        memoryPeak: null,
        ...(running || store.copyPace === undefined
          ? undefined
          : { precopyMs: copyMsOn(store, night) }),
        result: "success",
        ...(now < started + CHECKED_MS
          ? undefined
          : { size: { bytes: sizeOn(store, night), entries: 0 } }),
        startedAt: at(started),
        stopMs: null,
      },
      newest: { ageHours: 1, archiveBytes: 1, format: 4, name: "example" },
      nextRun: at(started + day),
      splitDisks: store.archive,
    },
    health: { latencyMs: 0, status: 200 },
    listeners: null,
    objectHistory: [{ at: at(now - 25 * hour), bytes: 1, volumes: 1 }],
    observedAt: at(now),
    retention: null,
    services: { celld: null, seaweedfs: null },
    storage: {
      filesystem: {
        availableBytes: roomAt(store, now) - staged,
        inodesFree: null,
        inodesTotal: null,
        inodesUsed: null,
        sizeBytes: roomAt(store, now),
        usedBytes: 0,
      },
      objects: {
        bytes: 1,
        collection: "rat-king-cells",
        deleteCount: 0,
        fileCount: 1,
        volumes: 1,
      },
      slots: { alarm: false, free: max - used, max },
    },
    unavailable: {},
  };
};

const watch = (
  store: Store,
  from: number,
  to: number,
  previous?: HealthDigest
) => {
  let digest = digestFrom(factsAt(store, from), previous);

  for (let now = from + 2 * hour; now <= to; now += 2 * hour) {
    digest = digestFrom(factsAt(store, now), digest);
  }

  return digest;
};

const nightsOf = (left: BackupNights | undefined) =>
  left?.kind === "measured" ? left.nights : Number.NaN;

const nightsLeft = (store: Store, now: number) => {
  const first = nightAt(store, now) + 1;

  const refused = Array.from({ length: 60 }, (_, index) => index).find(
    (index) => {
      const start = store.start + (first + index) * day;

      const need = backupNeed(
        { bytes: sizeOn(store, first + index), entries: 0 },
        store.archive
      );

      return roomAt(store, start) < need;
    }
  );

  return refused ?? 60;
};

const Growing = Schema.Struct({
  archive: Schema.Boolean,
  free: integer(400 * gib, 1500 * gib),
  freeUse: integer(0, 60 * gib),
  need: integer(60 * gib, 300 * gib),
  needUse: integer(0, 40 * gib),
  slotUse: integer(1, 300),
  start: epoch,
  used: integer(0, 1000),
});

it.prop(
  "the digest names as many nights as really pass before a backup is refused, also while a backup fills the disk",
  [Growing, integer(0, 11)],
  ([store, step]) => {
    const now = store.start + 4 * day + step * 2 * hour + 30 * minute;
    const digest = watch(store, now - 4 * day, now);
    const left = backupRunway(digest)?.room;
    const real = nightsLeft(store, now);

    const near = [-1, 1].map((sign) =>
      nightsLeft({ ...store, free: store.free + sign * minute }, now)
    );

    expect(left?.kind).toBe("measured");
    expect([real, ...near]).toContain(nightsOf(left));
  }
);

const Timed = Schema.Struct({
  ...Growing.fields,
  copyPace: integer(4, 14),
  need: integer(200 * gib, 400 * gib),
  runPace: integer(30, 58),
});

const nightsUnder = (
  store: Store,
  now: number,
  limitMs: number,
  msOn: (store: Store, night: number) => number
) => {
  const first = nightAt(store, now) + 1;

  const late = Array.from({ length: 60 }, (_, index) => index).find(
    (index) => msOn(store, first + index) >= limitMs
  );

  return late ?? 60;
};

it.prop(
  "the digest counts the nights until the copy takes 90 minutes or the whole backup 10 hours, and names whichever limit comes first, room included",
  [Timed, integer(0, 11)],
  ([store, step]) => {
    const now = store.start + 4 * day + step * 2 * hour + 30 * minute;
    const digest = watch(store, now - 4 * day, now);
    const left = backupRunway(digest);

    const nights = {
      copy: nightsOf(left?.copy),
      room: nightsOf(left?.room),
      run: nightsOf(left?.run),
    };

    const around = (
      limitMs: number,
      msOn: (store: Store, night: number) => number
    ) => [-10, 0, 10].map((ms) => nightsUnder(store, now, limitMs + ms, msOn));

    expect(around(90 * minute - 10_000, copyMsOn)).toContain(nights.copy);
    expect(around(10 * hour, runMsOn)).toContain(nights.run);

    const first = Math.min(nights.copy, nights.room, nights.run);

    const texts = [
      {
        line: `backup has room for ${first} more nights`,
        name: "room",
        nights: nights.room,
      },
      {
        line: `backup copy stays under its 90 minutes for ${first} more nights`,
        name: "copy time",
        nights: nights.copy,
      },
      {
        line: `backup stays under its 10 hours for ${first} more nights`,
        name: "whole run",
        nights: nights.run,
      },
    ];

    const said = texts.find((text) => text.nights === first);

    expect(
      digest.reasons.filter((reason) => reason.includes("more nights"))
    ).toEqual(first < BACKUP_NIGHTS_FLOOR ? [`${said?.line} (limit 5)`] : []);
    expect(summarize(digest)).toContain(
      `backup fits ${first} nights (${said?.name})`
    );
  }
);

it.prop(
  "only a backup that succeeded gives a time for the whole run, and a time that comes in later is filled in for the same night",
  [Growing, Schema.Literals(["success", "timeout", "oom-kill"])],
  ([store, result]) => {
    const now = store.start + 8 * hour;
    const facts = factsAt({ ...store, copyPace: 5 }, now);
    const early = digestFrom(factsAt(store, store.start + hour));

    const done = digestFrom(
      {
        ...facts,
        backup: {
          ...facts.backup,
          lastRun:
            facts.backup.lastRun === null
              ? null
              : { ...facts.backup.lastRun, result },
        },
      },
      early
    );

    const later = digestFrom(factsAt(store, store.start - hour), done);

    expect(early.backup.sizes).toEqual([
      { at: at(store.start), bytes: store.need, entries: 0 },
    ]);
    expect(done.backup.sizes).toEqual([
      {
        at: at(store.start),
        bytes: store.need,
        copyMs: copyMsOn({ ...store, copyPace: 5 }, 0),
        entries: 0,
        ...(result === "success" ? { runMs: RUN_MS } : undefined),
      },
    ]);
    expect(later.backup.sizes).toEqual(done.backup.sizes);
  }
);

it.prop(
  "the slowest of the last three backups with a known time sets the speed, and a run without a time does not push one out",
  [
    Schema.Array(Schema.NullOr(integer(20, 58))).check(
      Schema.isMinLength(5),
      Schema.isMaxLength(8)
    ),
    integer(20, 60),
    Schema.Literals([true, true, true, true, false]),
  ],
  ([drawn, growth, timed]) => {
    const paces = drawn.map((pace) => (timed ? pace : null));
    const last = Date.parse("2026-12-26T10:00:00Z");

    const runs = paces.map((pace, index) => {
      const value = 1000 + (index - paces.length + 1) * growth;

      return {
        at: last + (index - paces.length + 1) * day,
        ms: pace === null ? undefined : pace * value,
        value,
      };
    });

    const known = paces.filter((pace) => pace !== null).slice(-3);
    const slowest = Math.max(...known);

    const left = timeNights({
      limitMs: () => 60_000 + 0.5,
      nextStart: last + day,
      runs,
    });

    if (known.length === 0) {
      expect(left).toMatchObject({ kind: "unknown" });
    } else {
      const late = Array.from({ length: 60 }, (_, night) => night).find(
        (night) => slowest * (1000 + growth * (night + 1)) > 60_000
      );

      expect(left).toEqual({ kind: "measured", nights: late ?? 60 });
    }
  }
);

it("the start about to happen needs one more night of growth but loses only the hours until then", () => {
  const next = Date.parse("2026-12-26T10:00:00Z");
  const now = next - 23 * minute;
  const gb = 1_000_000_000;

  const line = (last: number, perDay: number, value: number) =>
    [3, 1, 0].map((days) => ({
      at: last - days * day,
      value: value - days * perDay * gb,
    }));

  expect(
    backupNights({
      free: line(now, -28, 763.8 * gb),
      needs: line(next - day, 24.525, 429.8 * gb),
      nextStart: next,
      now,
    })
  ).toEqual({ kind: "measured", nights: 6 });
});

it.prop(
  "the slots last as long as the faster of the last day and the last three days allows, and a refund never counts as time",
  [epoch, integer(-200, 400), integer(-200, 400), integer(1, 4000)],
  ([start, early, late, free]) => {
    const points = [
      { at: start, value: 5000 },
      { at: start + 2 * day, value: 5000 + early },
      { at: start + 3 * day, value: 5000 + early + late },
    ];

    const perDay = Math.max(0, late, (early + late) / 3);
    const left = slotDays(points, free);

    expect(left.kind).toBe("measured");

    if (left.kind === "measured") {
      expect(left.perDay).toBeCloseTo(perDay, 6);
      expect(left.days).toBeCloseTo(free / perDay, 6);
    }
  }
);

it.prop(
  "the digest warns under 14 days of volume slots, and a higher maximum adds days without changing the pace",
  [Growing],
  ([store]) => {
    const now = store.start + 4 * day;
    const digest = watch(store, store.start, now);
    const raised = digestFrom(factsAt(store, now + hour, 2 * SLOTS), digest);
    const before = slotRunway(digest);
    const after = slotRunway(raised);

    expect(before?.kind).toBe("measured");
    expect(after?.kind).toBe("measured");

    if (before?.kind === "measured" && after?.kind === "measured") {
      expect(Math.abs(after.perDay - before.perDay)).toBeLessThanOrEqual(1);
      expect(after.days).toBeGreaterThan(before.days);
      expect(
        digest.reasons.some((reason) => reason.startsWith("volume slots last"))
      ).toBe(before.days < SLOT_DAYS_FLOOR);
    }
  }
);

it.prop(
  "without a reading from a day earlier, or with none for 12 hours, the digest says it does not know",
  [Growing, integer(1, 11), integer(13, 60)],
  ([store, steps, gap]) => {
    const quiet = store.start + RUN_MS + hour;
    const fresh = watch(store, quiet, quiet + steps * 2 * hour - hour);
    const known = watch(store, quiet, quiet + 3 * day);

    const blind = digestFrom(
      {
        ...factsAt(store, quiet + 3 * day + gap * hour),
        storage: {
          ...factsAt(store, quiet + 3 * day + gap * hour).storage,
          filesystem: null,
          slots: null,
        },
      },
      known
    );

    expect(slotRunway(fresh)?.kind).toBe("unknown");
    expect(backupRunway(fresh)?.room.kind).toBe("unknown");
    expect(fresh.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^volume slot days unknown: no reading from a day/u
        ),
        expect.stringMatching(/^backup nights unknown \(room\): /u),
      ])
    );
    expect(backupRunway(known)?.room.kind).toBe("measured");
    expect(backupRunway(blind)?.room.kind).toBe("unknown");
  }
);

it.prop(
  "the readings kept for the pace stay under a hundred and survive the digest file",
  [Timed],
  ([store]) => {
    let digest = watch(store, store.start, store.start + 5 * day);

    for (let step = 1; step <= 60; step += 1) {
      digest = digestFrom(
        factsAt(store, store.start + 5 * day + step * minute),
        digest
      );
    }

    expect(digest.runway?.length).toBeLessThan(100);

    const read = Schema.decodeSync(DigestJson)(
      Schema.encodeSync(DigestJson)(digest)
    );

    expect(backupRunway(read)).toEqual(backupRunway(digest));
    expect(slotRunway(read)).toEqual(slotRunway(digest));
  }
);

it.prop(
  "a burst nearly three days ago still sets the pace after quiet days, and drops out after that",
  [Growing, integer(100, 500)],
  ([store, burst]) => {
    const from = store.start + RUN_MS + hour;
    const calm = { ...store, slotUse: 0 };
    const later = { ...calm, used: store.used + burst };
    const first = watch(calm, from, from);
    const digest = watch(later, from + 2 * hour, from + 3 * day, first);
    const left = slotRunway(digest);

    const next = slotRunway(
      watch(later, from + 74 * hour, from + 74 * hour, digest)
    );

    expect(left).toMatchObject({ kind: "measured" });
    expect(left?.kind === "measured" ? left.perDay : 0).toBeCloseTo(
      burst / 3,
      6
    );
    expect(next).toMatchObject({ kind: "measured", perDay: 0 });
  }
);

it.prop(
  "nights without a backup still add to what the next one needs",
  [integer(0, 5), integer(1, 40), integer(0, 1500)],
  ([missed, perNight, room]) => {
    const last = Date.parse("2026-12-26T10:00:00Z");
    const now = last + missed * day + 12 * hour;

    const left = backupNights({
      free: [1, 0].map((days) => ({ at: now - days * day, value: room })),
      needs: [1, 0].map((days) => ({
        at: last - days * day,
        value: 300 - days * perNight,
      })),
      nextStart: last + (missed + 1) * day,
      now,
    });

    const fits = Math.floor((room - 300) / perNight) - missed;

    expect(left).toEqual({
      kind: "measured",
      nights: Math.min(60, Math.max(0, fits)),
    });
  }
);

it("counts a night whose backup fits to the last byte, and not one byte less", () => {
  const last = Date.parse("2026-12-26T10:00:00Z");
  const now = last + 12 * hour;

  const nightsWith = (room: number, perNight: number) =>
    backupNights({
      free: [1, 0].map((days) => ({ at: now - days * day, value: room })),
      needs: [1, 0].map((days) => ({
        at: last - days * day,
        value: 300 - days * perNight,
      })),
      nextStart: last + day,
      now,
    });

  for (let perNight = 1; perNight <= 40; perNight += 1) {
    for (let nights = 1; nights < 60; nights += 1) {
      const room = 300 + perNight * nights;

      expect(nightsWith(room, perNight)).toEqual({ kind: "measured", nights });
      expect(nightsWith(room - 1, perNight)).toEqual({
        kind: "measured",
        nights: nights - 1,
      });
    }
  }
});

it.prop(
  "a jump in the backup's size three nights ago still sets its pace after nights without growth",
  [Growing, integer(10 * gib, 40 * gib)],
  ([store, jump]) => {
    const flat = { ...store, archive: true, freeUse: 0, needUse: 0 };
    const grown = { ...flat, need: flat.need + jump };
    const first = watch(flat, flat.start + hour, flat.start + 23 * hour);
    const now = flat.start + 3 * day + 9 * hour;
    const digest = watch(grown, flat.start + 25 * hour, now, first);

    const size = (nights: number) => {
      const before = backupNeed({ bytes: flat.need, entries: 0 }, true);
      const after = backupNeed({ bytes: grown.need, entries: 0 }, true);

      return after + ((after - before) / 3) * nights;
    };

    const refused = Array.from({ length: 60 }, (_, index) => index).find(
      (night) => flat.free < size(night + 1)
    );

    expect(backupRunway(digest)?.room).toEqual({
      kind: "measured",
      nights: refused ?? 60,
    });
  }
);

const nightsAlong = (
  store: Store,
  read: (now: number) => HealthFacts,
  days: number
) => {
  const from = store.start + 30 * minute;
  let digest = digestFrom(read(from));
  const seen: { readonly hours: number; readonly nights: string }[] = [];

  for (let now = from; now < store.start + days * day; now += 2 * hour) {
    digest = digestFrom(read(now), digest);
    const left = backupRunway(digest)?.room;

    const real = [-1, 0, 1].map((sign) =>
      nightsLeft({ ...store, free: store.free + sign * minute }, now)
    );

    if (now > store.start + 4 * day) {
      const nights = left?.kind === "measured" ? left.nights : undefined;

      const said =
        nights !== undefined && real.includes(nights) ? "right" : "wrong";

      seen.push({
        hours: (now - store.start) / hour,
        nights: nights === undefined ? "unknown" : said,
      });
    }
  }

  return seen;
};

it.prop(
  "a backup that was killed, or cut off by a restart of the host, never counts its leftover copy as used space",
  [Growing, Schema.Boolean],
  ([store, restarted]) => {
    const night = 5;
    const started = store.start + night * day;
    const killed = started + 3 * hour;

    const read = (now: number): HealthFacts => {
      const facts = factsAt(store, now);

      return now < killed || now >= started + day
        ? facts
        : {
            ...facts,
            backup: {
              ...facts.backup,
              lastRun: {
                endedAt: restarted ? null : at(killed),
                memoryPeak: null,
                result: restarted ? "success" : "oom-kill",
                startedAt: restarted ? null : at(started),
                stopMs: null,
              },
            },
            storage: {
              ...facts.storage,
              filesystem: {
                availableBytes:
                  roomAt(store, now) - Math.floor(sizeOn(store, night) / 2),
                inodesFree: null,
                inodesTotal: null,
                inodesUsed: null,
                sizeBytes: 1,
                usedBytes: 0,
              },
            },
          };
    };

    const seen = nightsAlong(store, read, 9);

    expect(seen.filter(({ nights }) => nights === "wrong")).toEqual([]);

    const blind = seen.filter(({ nights }) => nights === "unknown");

    expect(blind.length).toBeGreaterThan(0);
    expect(
      blind.every(
        ({ hours }) => hours > night * 24 + 3 && hours < (night + 1) * 24 + 7
      )
    ).toBe(true);
  }
);

it.prop(
  "the weekly restore drill's copy on the data disk never counts as used space",
  [Growing],
  ([store]) => {
    const drill = store.start + 4 * day + 11 * hour;

    const read = (now: number): HealthFacts => {
      const facts = factsAt(store, now);

      return now < drill || now > drill + 4 * hour
        ? facts
        : {
            ...facts,
            backup: { ...facts.backup, restoreDrill: true },
            storage: {
              ...facts.storage,
              filesystem: {
                availableBytes: 0,
                inodesFree: null,
                inodesTotal: null,
                inodesUsed: null,
                sizeBytes: 1,
                usedBytes: 0,
              },
            },
          };
    };

    expect(
      nightsAlong(store, read, 8).filter(({ nights }) => nights !== "right")
    ).toEqual([]);
  }
);

const needFixture = String.raw`
import json, pathlib, re, sys
script, trees = sys.argv[1], json.loads(sys.argv[2])
body = re.search(r'^def space_needs\(trees\):\n(?:(?: .*)?\n)+?(?=^def )', script, re.M).group(0)
entry = int(re.search(r'^STAGING_ENTRY_BYTES = (\d+)$', script, re.M).group(1))
found = []
for root in [pathlib.Path('/archive'), None]:
    scope = {'GIB': 1024 ** 3, 'STAGING_ENTRY_BYTES': entry, 'archive_root': root, 'data': pathlib.Path('/data')}
    exec(body, scope)
    found.append([need for _, need in scope['space_needs'](trees)])
print(json.dumps(found))
`;

const Tree = Schema.Struct({
  bytes: integer(0, 900 * gib),
  directories: integer(0, 1_000_000),
  files: integer(0, 9_000_000),
});

it.effect.prop(
  "the need is the one the backup itself checks before it starts, with and without an archive disk",
  { celld: Tree, seaweedfs: Tree },
  (trees) =>
    Effect.gen(function* need() {
      const exec = yield* localExec;

      const { stdout } = yield* exec.exec([
        "python3",
        "-I",
        "-c",
        needFixture,
        backupScript,
        JSON.stringify(trees),
      ]);

      const size = {
        bytes: trees.celld.bytes + trees.seaweedfs.bytes,
        entries:
          trees.celld.files +
          trees.celld.directories +
          trees.seaweedfs.files +
          trees.seaweedfs.directories,
      };

      const both = backupNeed(size, true);

      expect(JSON.parse(stdout)).toEqual([
        [both, both],
        [backupNeed(size, false)],
      ]);
    }).pipe(Effect.provide(NodeServices.layer))
);
