import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Match,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { nodeService, storeService } from "../../../stacks/nest/backup.ts";
import { healthScript } from "../../../stacks/nest/health-script.ts";
import {
  assess,
  backupTimer,
  collectHealth,
  Digest,
  Facts,
  freshBackupHours,
  objectSpikeFactor,
  probeLimit,
  retentionService,
  digestFrom,
} from "../../../stacks/nest/health.ts";
import type { HealthDigest, HealthFacts } from "../../../stacks/nest/health.ts";
import { declaredListeners } from "../src/listener-contract.ts";
import { localExec } from "../src/local-exec.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

const observedAt = "2026-10-09T15:00:00.000Z";

const dayEarlier = [
  { at: at("2026-10-08T14:00:00.000Z"), bytes: 461_857_984, volumes: 9 },
];

const healthy: HealthFacts = {
  backup: {
    lastRun: {
      endedAt: at("2026-10-09T12:34:32.000Z"),
      memoryPeak: 136_278_016,
      result: "success",
      startedAt: at("2026-10-09T12:32:39.000Z"),
      stopMs: 41_000,
    },
    newest: {
      ageHours: 2.5,
      archiveBytes: 378_553_952,
      format: 4,
      name: "20261009T123419.326905Z-00000000000000000000000000000000",
    },
    nextRun: at("2026-10-10T10:00:00.000Z"),
  },
  health: { latencyMs: 10, status: 200 },
  listeners: { count: 10, expected: 10 },
  objectHistory: dayEarlier,
  observedAt: at(observedAt),
  retention: {
    endedAt: at("2026-10-09T14:15:27.000Z"),
    result: "success",
    startedAt: at("2026-10-09T14:15:27.000Z"),
  },
  services: {
    celld: {
      activeEnterTimestamp: at("2026-10-09T12:33:36.000Z"),
      activeState: "active",
      nRestarts: 0,
    },
    seaweedfs: {
      activeEnterTimestamp: at("2026-10-09T12:33:36.000Z"),
      activeState: "active",
      nRestarts: 0,
    },
  },
  storage: {
    dirSizes: { ageHours: 6, celld: 58_409_685, seaweedfs: 1_523_063_415 },
    filesystem: {
      availableBytes: 600_000_000_000,
      inodesFree: 4_830_289,
      inodesTotal: 6_553_600,
      inodesUsed: 1_723_311,
      sizeBytes: 1_000_000_000_000,
      usedBytes: 400_000_000_000,
    },
    objects: {
      bytes: 461_857_984,
      collection: "rat-king-cells",
      deleteCount: 483_865,
      fileCount: 816_747,
      volumes: 9,
    },
    slots: { alarm: false, free: 39, max: 64 },
  },
  unavailable: {},
};

const digestOf = (facts: HealthFacts): HealthDigest => ({
  ...facts,
  ...assess(facts),
});

it("a healthy host reports ok with no reasons", () => {
  expect(assess(healthy)).toStrictEqual({ reasons: [], status: "ok" });
});

it.prop(
  "a service that is not active outside the backup's stop fails the digest, whatever else is true",
  [
    Facts,
    Schema.Literals(["celld", "seaweedfs"]),
    Schema.Literals(["inactive", "failed", "activating", "deactivating"]),
  ],
  ([facts, name, activeState]) => {
    const unit = facts.services[name] ?? healthy.services.celld;

    const down = {
      ...facts,
      backup: { ...facts.backup, lastRun: null },
      services: { ...facts.services, [name]: { ...unit, activeState } },
    };

    expect(assess(down).status).toBe("fail");
  }
);

it.prop(
  "the newest complete backup fails the digest exactly when it is older than the freshness limit",
  [Schema.Finite.check(Schema.isBetween({ maximum: 400, minimum: 0 }))],
  ([ageHours]) => {
    const { newest } = healthy.backup;

    if (newest === null) {
      return;
    }

    const facts = {
      ...healthy,
      backup: { ...healthy.backup, newest: { ...newest, ageHours } },
    };

    expect(assess(facts).status).toBe(
      ageHours > freshBackupHours ? "fail" : "ok"
    );
  }
);

it.prop(
  "an object count above the spike factor of the previous digest warns and never fails",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 5_000_000, minimum: 0 })),
    Schema.Int.check(Schema.isBetween({ maximum: 20_000_000, minimum: 0 })),
  ],
  ([before, now]) => {
    const withCount = (fileCount: number): HealthFacts => ({
      ...healthy,
      storage: {
        ...healthy.storage,
        objects: healthy.storage.objects && {
          ...healthy.storage.objects,
          fileCount,
        },
      },
    });

    const result = assess(withCount(now), digestOf(withCount(before)));

    expect(result.status).toBe(
      before > 0 && now > before * objectSpikeFactor ? "warn" : "ok"
    );
  }
);

const nullable = [
  "services.celld",
  "services.seaweedfs",
  "listeners",
  "storage.slots",
  "storage.objects",
  "storage.dataDirs",
  "backup.lastRun",
  "backup.newest",
  "backup.nextRun",
  "retention",
] as const;

const blank = (
  facts: HealthFacts,
  field: (typeof nullable)[number]
): HealthFacts => {
  const [group, key] = field.split(".");

  if (key === undefined) {
    return { ...facts, [field]: null };
  }

  if (group === "services") {
    return { ...facts, services: { ...facts.services, [key]: null } };
  }

  if (group === "storage") {
    return { ...facts, storage: { ...facts.storage, [key]: null } };
  }

  return { ...facts, backup: { ...facts.backup, [key]: null } };
};

it.prop(
  "unreadable host fields degrade the digest to warn with one reason each, never to fail",
  [Schema.Array(Schema.Literals(nullable)).check(Schema.isMinLength(1))],
  ([fields]) => {
    const unique = [...new Set(fields)];

    let facts = healthy;

    for (const field of unique) {
      facts = {
        ...blank(facts, field),
        unavailable: { ...facts.unavailable, [field]: "timed out" },
      };
    }

    const result = assess(facts);
    expect(result.status).toBe("warn");
    expect(result.reasons).toHaveLength(unique.length);
  }
);

it("a readable share with no complete backup fails the digest", () => {
  expect(assess(blank(healthy, "backup.newest")).status).toBe("fail");
});

it.prop(
  "a unit start warns only when it is recent and outside the last backup run",
  [Schema.Int.check(Schema.isBetween({ maximum: 7200, minimum: 0 }))],
  ([secondsAgo]) => {
    const now = Date.parse(observedAt);
    const enteredAt = now - secondsAgo * 1000;
    const began = now - 50 * 60_000;
    const ended = now - 48 * 60_000;

    const facts: HealthFacts = {
      ...healthy,
      backup: {
        ...healthy.backup,
        lastRun: healthy.backup.lastRun && {
          ...healthy.backup.lastRun,
          endedAt: DateTime.makeUnsafe(ended),
          startedAt: DateTime.makeUnsafe(began),
        },
      },
      services: {
        ...healthy.services,
        celld: healthy.services.celld && {
          ...healthy.services.celld,
          activeEnterTimestamp: DateTime.makeUnsafe(enteredAt),
        },
      },
    };

    const planned = enteredAt >= began && enteredAt <= ended + 120_000;
    const recent = enteredAt > now - 3_600_000;

    expect(assess(facts).status).toBe(recent && !planned ? "warn" : "ok");
  }
);

const probes = {
  "backup.lastRun": (argv: readonly string[]) => argv.includes("--output=cat"),
  "backup.newest": (argv: readonly string[]) => argv.includes("share"),
  "backup.nextRun": (argv: readonly string[]) => argv.includes(backupTimer),
  listeners: (argv: readonly string[]) => argv[0] === "ss",
  retention: (argv: readonly string[]) => argv.includes(retentionService),
  "services.celld": (argv: readonly string[]) =>
    argv.includes(nodeService) && argv.includes("--property=ActiveState"),
  "services.seaweedfs": (argv: readonly string[]) =>
    argv.includes(storeService) && argv.includes("--property=ActiveState"),
  stopMemory: (argv: readonly string[]) => argv.includes("memory"),
  "storage.dirSizes": (argv: readonly string[]) => argv[0] === "cat",
  "storage.filesystem": (argv: readonly string[]) => argv[0] === "df",
  "storage.objects": (argv: readonly string[]) => argv.includes("volumes"),
  "storage.slots": (argv: readonly string[]) => argv.includes("diagnose"),
};

const dfReply =
  "    1B-blocks         Used        Avail  Inodes   IUsed   IFree\n1000000000000 400000000000 600000000000 6553600 1723311 4830289\n";

const sizesFile = "/home/example/.config/rat-king/data-sizes.json";

const cgroup = (unit: string) => `/user.slice/rat-king.slice/${unit}`;

const reply = (argv: readonly string[]) => {
  const control = argv.find((arg) => arg.endsWith(".service"));

  if (argv.includes("--property=ControlGroup") && control !== undefined) {
    return cgroup(control);
  }

  if (argv[0] === "ss") {
    return declaredListeners("192.0.2.10", true, false)
      .map(
        ({ address, port, unit }) =>
          `LISTEN 0 4096 ${address}:${port} 0.0.0.0:* cgroup:${cgroup(unit)}`
      )
      .join("\n");
  }

  if (argv.includes("memory")) {
    return JSON.stringify({
      celld: {
        anon: 536_870_912,
        current: 1_073_741_824,
        file: 536_870_912,
        max: 8_589_934_592,
        peak: 2_147_483_648,
      },
      seaweedfs: {
        anon: 1_073_741_824,
        current: 2_147_483_648,
        file: 1_073_741_824,
        max: 4_831_838_208,
        peak: 4_294_967_296,
      },
    });
  }

  if (argv.includes("--property=ActiveState")) {
    return "ActiveState=active\nNRestarts=0\nActiveEnterTimestamp=@1791549216\n";
  }

  if (argv.includes("--property=InvocationID")) {
    return "Result=success\nExecMainStartTimestamp=@1791549159\nExecMainExitTimestamp=@1791549272\nMemoryPeak=136278016\nInvocationID=0123456789abcdef0123456789abcdef\n";
  }

  if (argv[0] === "journalctl") {
    return "[05:33:36.816] INFO (#1): BACKUP_STOP_MS 41000\n";
  }

  if (argv.includes(backupTimer)) {
    return "NextElapseUSecRealtime=@1791626400\n";
  }

  if (argv.includes(retentionService)) {
    return "Result=success\nExecMainStartTimestamp=@1791558927\nExecMainExitTimestamp=@1791558927\n";
  }

  if (argv.includes("diagnose")) {
    return '{"freeVolumeSlots": 39, "maxVolumeSlots": 64, "alarm": false}\n';
  }

  if (argv.includes("volumes")) {
    return '{"fileCount": 816747, "deleteCount": 483865, "bytes": 461857984, "volumes": 9}\n';
  }

  if (argv.includes("share")) {
    return '{"newest": {"name": "20261009T123419.326905Z-00000000000000000000000000000000", "format": 4, "archiveBytes": 378553952}}\n';
  }

  if (argv[0] === "df") {
    return dfReply;
  }

  if (argv[0] === "cat") {
    return JSON.stringify({
      celld: 58_409_685,
      measuredAt: Date.parse(observedAt) / 1000 - 6 * 3600,
      seaweedfs: 1_523_063_415,
    });
  }

  return "";
};

it.effect.prop(
  "a hung probe nulls only its own field and the digest still completes",
  [Schema.Literals([...Object.keys(probes), "health"])],
  ([hung]) =>
    Effect.gen(function* hungProbe() {
      yield* TestClock.setTime(Date.parse(observedAt));

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          const matcher = Object.entries(probes).find(
            ([name]) => name === hung
          )?.[1];

          return matcher !== undefined && matcher(command)
            ? Effect.never
            : Effect.succeed({ code: 0, stdout: reply(command) });
        },
      };

      const client = HttpClient.make((request) =>
        hung === "health"
          ? Effect.never
          : Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("ok"))
            )
      );

      const fiber = yield* collectHealth(shell, {
        backupRoot: "/srv/backups",
        bucket: "rat-king-cells",
        dataRoot: "/data",
        healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
        home: "/home/example",
        publicIPv4: "192.0.2.10",
        sidecar: false,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.forkChild
      );

      yield* TestClock.adjust(Duration.toMillis(probeLimit));
      const facts = yield* Fiber.join(fiber);

      expect(facts.unavailable).toStrictEqual({ [hung]: "timed out" });
      expect(facts.stopMemory).toStrictEqual(
        hung === "stopMemory"
          ? null
          : {
              celld: {
                anon: 536_870_912,
                current: 1_073_741_824,
                file: 536_870_912,
                max: 8_589_934_592,
                peak: 2_147_483_648,
              },
              seaweedfs: {
                anon: 1_073_741_824,
                current: 2_147_483_648,
                file: 1_073_741_824,
                max: 4_831_838_208,
                peak: 4_294_967_296,
              },
            }
      );
      expect(assess(facts).status).toBe(hung === "health" ? "fail" : "warn");
    })
);

it.effect.prop(
  "health compares the latest permitted backup invocation log with prior digest samples, not live memory",
  [Schema.Literals(["growth", "steady", "no-journal"])],
  ([mode]) =>
    Effect.gen(function* preStopGrowth() {
      const now = Date.parse(observedAt);
      yield* TestClock.setTime(now);

      const charge = (anon: number) => ({
        anon,
        current: anon,
        max: 4_831_838_208,
        peak: 4_294_967_296,
      });

      const previousMemory = {
        celld: charge(1_000_000_000),
        preStopHistory: [1_550_000_000, 1_390_000_000, 1_710_000_000].map(
          (anon, index) => ({
            at: now - (3 - index) * 86_400_000,
            charge: charge(anon),
            unit: "seaweedfs" as const,
          })
        ),
      };

      const journal = `BACKUP_STOP_MEMORY rat-king-celld.service malformed\n[12:30:00.000] INFO (#1): BACKUP_STOP_MEMORY rat-king-seaweedfs.service ${JSON.stringify(charge(mode === "growth" ? 3_290_000_000 : 1_650_000_000))}\nBACKUP_STOP_MEMORY rat-king.slice {}\nBACKUP_RECOVERY_ARMED`;

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          if (command.includes("--output=cat")) {
            return Effect.succeed({
              code: 0,
              stdout: mode === "no-journal" ? "" : journal,
            });
          }

          return Effect.succeed({ code: 0, stdout: reply(command) });
        },
      };

      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
      );

      const facts = yield* collectHealth(
        shell,
        {
          backupRoot: "/srv/backups",
          bucket: "rat-king-cells",
          dataRoot: "/data",
          healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
          home: "/home/example",
          publicIPv4: "192.0.2.10",
          sidecar: false,
        },
        previousMemory
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));

      const nightOf = (date: string, before?: HealthDigest) =>
        digestFrom(
          {
            ...healthy,
            backup: {
              ...healthy.backup,
              lastRun: {
                endedAt: at(`${date}T12:34:32.000Z`),
                memoryPeak: null,
                precopyMs: 30_000,
                result: "success",
                size: { bytes: 1_000_000_000, entries: 100 },
                startedAt: at(`${date}T12:32:39.000Z`),
                stopMs: null,
              },
            },
            objectHistory: [],
            observedAt: at(`${date}T14:00:00.000Z`),
          },
          before
        );

      const dayBefore = nightOf("2026-10-08", nightOf("2026-10-07"));

      const verdict = digestFrom(facts, dayBefore);

      expect(verdict.objectHistory?.map((sample) => sample.at)).toEqual([
        at("2026-10-08T14:00:00.000Z"),
        at(observedAt),
      ]);

      const growth =
        "seaweedfs pre-stop anonymous memory grew to 3290000000 bytes vs prior-night median 1550000000 bytes";

      expect(facts.stopMemory?.seaweedfs?.anon).toBe(1_073_741_824);
      expect(facts.stopMemory?.preStopHistory?.length).toBe(
        mode === "no-journal" ? 3 : 4
      );
      expect(facts.unavailable).toEqual({});
      expect(verdict.status).toBe(mode === "growth" ? "warn" : "ok");
      expect(verdict.reasons.some((reason) => reason.startsWith(growth))).toBe(
        mode === "growth"
      );
    })
);

it.effect.prop(
  "only a retention alarm after the latest confirmed publication warns, without marking the successful backup failed",
  [Schema.Literals(["normal", "before", "after", "cleared", "unpublished"])],
  ([mode]) =>
    Effect.gen(function* retentionWarning() {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(observedAt)));

      const alarm =
        "BACKUP_RETENTION_ALARM reason=removal-limit kept=22 wouldRemove=12";

      const published = "BACKUP_PUBLISHED example";

      const journals = {
        after: `${published}\n${alarm}`,
        before: `${alarm}\n${published}`,
        cleared: `${published}\n${alarm}\n${published}`,
        normal: `${published}\nBACKUP_RETENTION_REMOVED example 42`,
        unpublished: alarm,
      };

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          return Effect.succeed({
            code: 0,
            stdout:
              command[0] === "journalctl" ? journals[mode] : reply(command),
          });
        },
      };

      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
      );

      const facts = yield* collectHealth(shell, {
        backupRoot: "/srv/backups",
        bucket: "rat-king-cells",
        dataRoot: "/data",
        healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
        home: "/home/example",
        publicIPv4: "192.0.2.10",
        sidecar: false,
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      expect(facts.backup.lastRun?.result).toBe("success");
      expect(facts.backup.lastRun?.retentionRefused).toBe(mode === "after");
      expect(assess(facts).reasons.includes("backup retention refused")).toBe(
        mode === "after"
      );
      expect(assess(facts).reasons).not.toContain("last backup run failed");
    })
);

it.effect.prop(
  "capacity and global sync warnings independently reach the digest even when backup succeeds",
  {
    copyMs: Schema.Int.check(
      Schema.isBetween({ maximum: 5_400_000, minimum: 0 })
    ),
    fallback: Schema.Boolean,
    precopy: Schema.Literals(["guess", "measured", "none"]),
    snapshot: Schema.Boolean,
  },
  ({ copyMs, fallback, precopy, snapshot }) =>
    Effect.gen(function* capacityWarnings() {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(observedAt)));

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          return Effect.succeed({
            code: 0,
            stdout:
              command[0] === "journalctl"
                ? [
                    ...(fallback
                      ? [
                          "BACKUP_SYNC_FALLBACK reason=io-error action=global-sync",
                        ]
                      : []),
                    ...{
                      guess: ["BACKUP_PRECOPY_CAPACITY bytes=322122547200"],
                      measured: [
                        `BACKUP_PRECOPY_CAPACITY elapsedMs=${copyMs} budgetMs=5400000`,
                      ],
                      none: [],
                    }[precopy],
                    `[11:02:04.634] INFO (#1): BACKUP_PHASE precopy ${copyMs}`,
                    "BACKUP_PHASE stop-node 10796",
                    ...(snapshot
                      ? [
                          "BACKUP_SNAPSHOT_CAPACITY elapsedMs=112501 budgetMs=150000",
                        ]
                      : []),
                    "BACKUP_PUBLISHED example",
                  ].join("\n")
                : reply(command),
          });
        },
      };

      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
      );

      const facts = yield* collectHealth(shell, {
        backupRoot: "/srv/backups",
        bucket: "rat-king-cells",
        dataRoot: "/data",
        healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
        home: "/home/example",
        publicIPv4: "192.0.2.10",
        sidecar: false,
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      expect(facts.backup.lastRun?.result).toBe("success");
      expect(facts.backup.lastRun?.syncFallback).toBe(fallback);
      expect(facts.backup.lastRun?.precopyCapacity).toBe(
        precopy === "measured"
      );
      expect(facts.backup.lastRun?.precopyMs).toBe(copyMs);
      expect(facts.backup.lastRun?.snapshotCapacity).toBe(snapshot);

      const digest = assess(facts);

      expect(
        digest.reasons.some((reason) => reason.includes("BACKUP_SYNC_FALLBACK"))
      ).toBe(fallback);
      expect(
        digest.reasons.includes("backup copy used >75% of its time limit")
      ).toBe(precopy === "measured");
      expect(
        digest.reasons.includes("backup snapshot used >75% of its stop budget")
      ).toBe(snapshot);
    })
);

const shareFixture = String.raw`
import contextlib, io, json, os, pathlib, sys, tempfile
script, entries = sys.argv[1], json.loads(sys.argv[2])
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    complete = []
    for index, kind in enumerate(entries):
        name = '202610%02dT000000.000000Z-%032x' % (1 + index % 28, index)
        path = root / (('.mailbox-publish-' + name) if kind == 'hidden' else name)
        if kind == 'symlink':
            (root / ('target-' + str(index))).mkdir()
            path.symlink_to(root / ('target-' + str(index)))
            continue
        path.mkdir()
        if kind != 'no-manifest':
            (path / 'manifest.json').write_text(json.dumps({'format': 4}))
        if kind != 'no-archive':
            (path / 'mailbox.tar.gz').write_bytes(b'x' * index)
        if kind == 'complete':
            complete.append(name)
    sys.argv = ['health', 'share', str(root)]
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        exec(script, {})
    found = json.loads(out.getvalue())['newest']
    expected = max(complete) if complete else None
    assert (found and found['name']) == expected, (found, expected)
print('NEWEST_COMPLETE_BACKUP_SELECTED')
`;

it.effect.prop(
  "the share reader reports the newest complete backup and skips partial, hidden and linked directories",
  {
    entries: Arbitrary.schema(
      Schema.Array(
        Schema.Literals([
          "complete",
          "no-manifest",
          "no-archive",
          "hidden",
          "symlink",
        ])
      ).check(Schema.isMaxLength(12))
    ),
  },
  ({ entries }) =>
    Effect.gen(function* share() {
      const exec = yield* localExec;

      const result = yield* exec.exec([
        "python3",
        "-I",
        "-c",
        shareFixture,
        healthScript,
        JSON.stringify(entries),
      ]);

      expect(result.stdout.trim()).toBe("NEWEST_COMPLETE_BACKUP_SELECTED");
    }).pipe(Effect.provide(NodeServices.layer))
);

const inputFor = {
  backupRoot: "/srv/backups",
  bucket: "rat-king-cells",
  dataRoot: "/data",
  healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
  home: "/home/example",
  publicIPv4: "192.0.2.10",
  sidecar: false,
};

const okClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
);

it.effect.prop(
  "a refused preflight fails the digest on the existing probes even if its journal is unavailable",
  [Schema.Boolean],
  ([available]) =>
    Effect.gen(function* refusal() {
      yield* TestClock.setTime(Date.parse(observedAt));

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          if (command[0] === "journalctl") {
            return Effect.succeed({
              code: available ? 0 : 126,
              stdout:
                "BACKUP_STEP_FAILED preflight Not enough local space for a staging snapshot: /private-path",
            });
          }

          const response = reply(command);

          return Effect.succeed({
            code: 0,
            stdout: command.includes("--property=InvocationID")
              ? response.replace("Result=success", "Result=exit-code")
              : response,
          });
        },
      };

      const facts = yield* collectHealth(shell, inputFor).pipe(
        Effect.provideService(HttpClient.HttpClient, okClient)
      );

      const digest = assess(facts);

      expect(digest.status).toBe("fail");
      expect(digest.reasons.join(" ")).toContain(
        available ? "before stopping mail" : "at an unknown stage"
      );
      expect(digest.reasons.join(" ")).not.toContain("private-path");
    })
);

it.effect.prop(
  "the digest reads the data filesystem from df and never walks a directory; directory sizes come only from the once-a-day sizes file, shown with their age, and missing, malformed or stale sizes are said plainly",
  [Schema.Literals(["missing", "fresh", "stale", "malformed"])],
  ([sizes]) =>
    Effect.gen(function* noWalk() {
      yield* TestClock.setTime(Date.parse(observedAt));
      const commands: (readonly string[])[] = [];
      const age = sizes === "stale" ? 72 : 6;

      const sizesReply = Match.value(sizes).pipe(
        Match.when("missing", () => ({ code: 1, stdout: "" })),
        Match.when("malformed", () => ({ code: 0, stdout: "{" })),
        Match.orElse(() => ({
          code: 0,
          stdout: JSON.stringify({
            celld: 58_409_685,
            measuredAt: Date.parse(observedAt) / 1000 - age * 3600,
            seaweedfs: 1_523_063_415,
          }),
        }))
      );

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);
          commands.push(argv);

          return Effect.succeed(
            command[0] === "cat" && command.includes(sizesFile)
              ? sizesReply
              : { code: 0, stdout: reply(command) }
          );
        },
      };

      const facts = yield* collectHealth(shell, inputFor).pipe(
        Effect.provideService(HttpClient.HttpClient, okClient)
      );

      const programs = commands.flatMap((argv) => argv.slice(0, 5));

      expect(programs).not.toContain("du");
      expect(programs).not.toContain("find");

      expect(commands).toContainEqual([
        "timeout",
        "-k",
        "2",
        "20",
        "df",
        "-B1",
        "--output=size,used,avail,itotal,iused,iavail",
        "/data",
      ]);

      expect(facts.storage.filesystem).toStrictEqual(
        healthy.storage.filesystem
      );

      const reasons = assess(facts).reasons.join("; ");

      if (sizes === "missing" || sizes === "malformed") {
        expect(facts.storage.dirSizes).toBeNull();
        expect(facts.unavailable["storage.dirSizes"]).toBe(
          sizes === "missing" ? "not measured yet or unreadable" : "malformed"
        );

        return;
      }

      expect(facts.storage.dirSizes).toStrictEqual({
        ageHours: age,
        celld: 58_409_685,
        seaweedfs: 1_523_063_415,
      });
      expect("storage.dirSizes" in facts.unavailable).toBe(false);
      expect(reasons.includes("directory sizes 72.0h old")).toBe(
        sizes === "stale"
      );
    })
);

const Level = Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 }));

const SignedLevel = Schema.Int.check(
  Schema.isBetween({ maximum: 400, minimum: -100 })
);

const dfHeader =
  "    1B-blocks         Used        Avail  Inodes   IUsed   IFree";

const dfRow = (avail: number) =>
  `1000000000000 400000000000 ${avail} 6553600 1723311 4830289`;

it.effect.prop(
  "df must give exactly one header and one data row; a negative Avail, which GNU df prints when reserved space is in use, is kept and fails the digest",
  [
    Schema.Literals([
      "one row",
      "unknown inodes",
      "mixed inodes",
      "two rows",
      "no header",
      "header only",
    ]),
    SignedLevel,
  ],
  ([form, avail]) =>
    Effect.gen(function* dfReplyForm() {
      yield* TestClock.setTime(Date.parse(observedAt));
      const availableBytes = avail * 1_000_000_000;

      const text = Match.value(form).pipe(
        Match.when("one row", () => `${dfHeader}\n${dfRow(availableBytes)}\n`),
        Match.when(
          "two rows",
          () =>
            `${dfHeader}\n${dfRow(availableBytes)}\n${dfRow(availableBytes)}\n`
        ),
        Match.when(
          "unknown inodes",
          () =>
            `${dfHeader}\n1000000000000 400000000000 ${availableBytes} - - -\n`
        ),
        Match.when(
          "mixed inodes",
          () =>
            `${dfHeader}\n1000000000000 400000000000 ${availableBytes} 6553600 - 4830289\n`
        ),
        Match.when(
          "no header",
          () => `${dfRow(availableBytes)}\n${dfRow(availableBytes)}\n`
        ),
        Match.orElse(() => `${dfHeader}\n`)
      );

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          return Effect.succeed({
            code: 0,
            stdout: command[0] === "df" ? text : reply(command),
          });
        },
      };

      const facts = yield* collectHealth(shell, inputFor).pipe(
        Effect.provideService(HttpClient.HttpClient, okClient)
      );

      if (form !== "one row" && form !== "unknown inodes") {
        expect(facts.storage.filesystem).toBeNull();
        expect(facts.unavailable["storage.filesystem"]).toBe("malformed");

        return;
      }

      expect(facts.storage.filesystem?.availableBytes).toBe(availableBytes);

      const stored = yield* Schema.decodeUnknownEffect(Facts)(
        yield* Schema.encodeEffect(Facts)(facts)
      );

      expect(stored.storage.filesystem?.availableBytes).toBe(availableBytes);
      expect(stored.storage.filesystem?.inodesTotal).toBe(
        form === "unknown inodes" ? null : 6_553_600
      );

      const { reasons, status } = assess(facts);

      expect(reasons.some((reason) => reason.includes("space free"))).toBe(
        avail < 150
      );

      if (avail < 50) {
        expect(status).toBe("fail");
      }
    })
);

const rank = { fail: 2, ok: 0, warn: 1 } as const;

const levelOf = (free: number) => {
  if (free < 50) {
    return "fail" as const;
  }

  return free < 150 ? ("warn" as const) : ("ok" as const);
};

it.prop(
  "low space or low inodes on the data filesystem fail under 5% free and warn under 15%; a filesystem without inode counts is judged on space alone",
  {
    available: Arbitrary.schema(SignedLevel),
    inodeCounts: Arbitrary.schema(Schema.Boolean),
    inodesFree: Arbitrary.schema(Level),
  },
  ({ available, inodeCounts, inodesFree }) => {
    const sizeBytes = 1000 * 2 ** 30;
    const availableBytes = available * 2 ** 30;
    const inodesTotal = inodeCounts ? 1000 : 0;
    const free = inodeCounts ? inodesFree : 0;

    const facts: HealthFacts = {
      ...healthy,
      storage: {
        ...healthy.storage,
        filesystem: {
          availableBytes,
          inodesFree: free,
          inodesTotal,
          inodesUsed: inodesTotal - free,
          sizeBytes,
          usedBytes: sizeBytes - availableBytes,
        },
      },
    };

    const space = levelOf(available);
    const inodes = inodeCounts ? levelOf(inodesFree) : "ok";
    const { reasons, status } = assess(facts);

    expect(rank[status]).toBe(Math.max(rank[space], rank[inodes]));
    expect(reasons.some((reason) => reason.includes("space free"))).toBe(
      space !== "ok"
    );
    expect(reasons.some((reason) => reason.includes("inodes free"))).toBe(
      inodes !== "ok"
    );
  }
);

it("a digest written before this change, with the old directory walk field, still decodes as a prior digest", () => {
  const {
    dirSizes: _sizes,
    filesystem: _filesystem,
    ...storage
  } = healthy.storage;

  const legacy = {
    ...Schema.encodeSync(Facts)(healthy),
    reasons: [],
    status: "ok",
    storage: {
      ...Schema.encodeSync(Facts)(healthy).storage,
      ...storage,
      dataDirs: { celld: 1, seaweedfs: 2 },
      dirSizes: undefined,
      filesystem: undefined,
    },
  };

  const text = JSON.stringify(legacy);

  expect(() =>
    Schema.decodeUnknownSync(Schema.fromJsonString(Digest))(text)
  ).not.toThrow();
});

const Tree = Schema.Struct({
  bytes: Schema.Int.check(Schema.isBetween({ maximum: 1e12, minimum: 0 })),
  directories: Schema.Int.check(Schema.isBetween({ maximum: 1e6, minimum: 0 })),
  files: Schema.Int.check(Schema.isBetween({ maximum: 1e7, minimum: 0 })),
});

it.effect.prop(
  "the size a backup measured before it started comes from its own journal, and is absent when it did not get that far",
  [Tree, Tree, Schema.Boolean],
  ([celld, seaweedfs, passed]) =>
    Effect.gen(function* measuredSize() {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(observedAt)));

      const line = passed
        ? `[10:01:37.642] INFO (#1): BACKUP_PREFLIGHT_PASSED ${JSON.stringify({ celld: { ...celld, omitEpochs: true, unclearMailboxes: 2 }, seaweedfs })} elapsedMs=96391.082727`
        : "BACKUP_STEP_FAILED preflight";

      const shell = {
        exec: (argv: readonly string[]) => {
          const command = argv.slice(4);

          return Effect.succeed({
            code: 0,
            stdout:
              command[0] === "journalctl"
                ? `[10:00:01.246] INFO (#1):\n${line}\nBACKUP_SNAPSHOT_CAPTURED {"celld": {"bytes": 1}}\n`
                : reply(command),
          });
        },
      };

      const facts = yield* collectHealth(shell, {
        ...inputFor,
        splitDisks: true,
      }).pipe(Effect.provideService(HttpClient.HttpClient, okClient));

      const size = {
        bytes: celld.bytes + seaweedfs.bytes,
        entries:
          celld.files +
          celld.directories +
          seaweedfs.files +
          seaweedfs.directories,
      };

      expect(facts.backup.lastRun?.size).toEqual(passed ? size : undefined);
      expect(facts.backup.splitDisks).toBe(true);
      expect(facts.unavailable).toEqual({});
    })
);

it.effect.prop(
  "a reading counts as taken during the weekly restore drill from Wednesday 1 PM Los Angeles time for as long as the drill may run, summer and winter, and only where one is set up",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 200, minimum: 0 })),
    Schema.Union([
      Schema.Literals([-1, 0, 240, 245, 246]),
      Schema.Int.check(Schema.isBetween({ maximum: 5000, minimum: -5000 })),
    ]),
    Schema.Boolean,
  ],
  ([week, offset, weeklyDrill]) =>
    Effect.gen(function* drillWindow() {
      const start = DateTime.makeZonedUnsafe(
        { day: 7 + 7 * week, hour: 13, month: 1, year: 2026 },
        { adjustForTimeZone: true, timeZone: "America/Los_Angeles" }
      );

      const now = DateTime.toEpochMillis(start) + offset * 60_000;
      yield* TestClock.setTime(now);

      const facts = yield* collectHealth(
        {
          exec: (argv: readonly string[]) =>
            Effect.succeed({ code: 0, stdout: reply(argv.slice(4)) }),
        },
        { ...inputFor, weeklyDrill }
      ).pipe(Effect.provideService(HttpClient.HttpClient, okClient));

      expect(facts.backup.restoreDrill).toBe(
        weeklyDrill && offset >= 0 && offset <= 245
      );
    })
);
