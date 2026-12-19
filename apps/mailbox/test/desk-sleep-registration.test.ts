import { promisify } from "node:util";

import { it } from "@effect/vitest";
import { Arbitrary, Console, Effect, Queue, Schema } from "effect";
import { constVoid } from "effect/Function";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import {
  healthy,
  recorder,
  settings,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { EncryptedEnvelope } from "../../../packages/lexicon/src/defs.ts";
import type { MailboxHealthValue } from "../../../packages/mailbox-client/src/health.ts";
import { probeDesk } from "../../../packages/ratking-client/src/desk-wake.ts";
import type { SleepDropReading } from "../../../stacks/nest/alarm-desk-sleep.ts";
import {
  CANARY_DEADLINE_MS,
  CANARY_INTERVAL_MS,
  SLEEP_ARM_MS,
  SLEEP_TTL_MS,
  deskWakeStatus,
} from "../../../stacks/nest/alarm-desk-wake.ts";
import type {
  DeskWakePorts,
  DeskWakeSighting,
} from "../../../stacks/nest/alarm-desk-wake.ts";
import { lookupWindow } from "../../../stacks/nest/alarm-mail.ts";
import {
  AlarmJournal,
  deskWakeReadings,
  emptyJournal,
  runAlarmCycle,
} from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const start = 1_800_000_000_000;

const desks = ["alpha/desk", "beta/desk"] as const;

const Desk = Schema.Literals(desks);

const Step = Schema.Struct({
  desk: Desk,
  kind: Schema.Literals([
    "sleep",
    "release",
    "exit",
    "restore",
    "mail",
    "ack",
    "retire",
  ]),
});

type StepValue = typeof Step.Type;

interface Mailbox {
  live: boolean;
  retired: boolean;
  wake: number | null;
}

interface World {
  readonly boxes: Map<string, Mailbox>;
  readonly drops: SleepDropReading[];
  journal: AlarmJournalValue;
  readonly queue: Queue.Queue<Effect.Effect<void>>;
  serial: number;
}

interface Model {
  readonly asleep: Set<string>;
  minute: number;
  readonly registered: Set<string>;
  readonly sent: Set<string>;
}

const JournalJson = Schema.fromJsonString(AlarmJournal);

const alphabet = "234567abcdefghijklmnopqrstuvwxyz";

const tid = (serial: number) =>
  `2222222222${[1024, 32, 1].map((unit) => alphabet[Math.floor(serial / unit) % 32]).join("")}`;

const dropId = (serial: number) =>
  `${String(BigInt(start) * 1_000_000n + BigInt(serial)).padStart(20, "0")}-${"a".repeat(32)}`;

const sealed = (messageId: string) =>
  Schema.decodeSync(EncryptedEnvelope)({
    aad: {
      messageId,
      recipientDid: "did:web:waker.invalid",
      recipientKeyId: "did:web:waker.invalid#encryption",
      senderDid: "did:web:sender.invalid",
    },
    ciphertext: { $bytes: "AQ==" },
    enc: { $bytes: "AQ==" },
    suite: { aeadId: 0, kdfId: 0, kemId: 0 },
    version: 1,
  });

const healthOf = (box: Mailbox, at: number): MailboxHealthValue => ({
  complete: true,
  lastAck: null,
  lease: box.live
    ? { expiresAt: at + 60_000, generation: 1, holder: "reader", pane: null }
    : null,
  oldestWake: null,
  oldestWakeSinceAck:
    box.wake === null
      ? null
      : { at, id: tid(box.wake), sender: "did:web:sender.invalid" },
  quietUnacked: 0,
  retired: box.retired,
});

const quiet = Effect.provideService(Console.Console, {
  ...console,
  log: constVoid,
});

const applyToWorld = (step: StepValue, world: World) => {
  const box = world.boxes.get(step.desk) ?? {
    live: true,
    retired: false,
    wake: null,
  };

  world.serial += 1;

  if (step.kind === "sleep" || step.kind === "release") {
    const id = dropId(world.serial);

    world.drops.push({
      drop: { action: step.kind, id, name: step.desk },
      id,
    });
  }

  const changes: Partial<Record<StepValue["kind"], Mailbox>> = {
    ack: { ...box, wake: null },
    exit: { ...box, live: false },
    mail: { ...box, wake: box.wake ?? world.serial },
    restore: { ...box, live: true },
    retire: { ...box, retired: true },
  };

  world.boxes.set(step.desk, changes[step.kind] ?? box);
};

const expectedWakes = (model: Model, world: World) =>
  [...model.registered].flatMap((name) => {
    const box = world.boxes.get(name);

    if (
      box === undefined ||
      box.live ||
      box.retired ||
      box.wake === null ||
      model.sent.has(tid(box.wake))
    ) {
      return [];
    }

    return [tid(box.wake)];
  });

const applyToModel = (step: StepValue, model: Model) => {
  if (step.kind === "sleep") {
    model.registered.add(step.desk);
    model.asleep.delete(step.desk);
  }

  if (step.kind === "release") {
    model.registered.delete(step.desk);
    model.asleep.delete(step.desk);
  }
};

const observeInModel = (model: Model, world: World) => {
  for (const name of model.registered) {
    const box = world.boxes.get(name) ?? {
      live: true,
      retired: false,
      wake: null,
    };

    if (box.retired || (box.live && model.asleep.has(name))) {
      model.registered.delete(name);
      model.asleep.delete(name);
    } else if (!box.live) {
      model.asleep.add(name);
    }
  }
};

const cycle = Effect.fn("Test.sleepCycle")(function* cycle(
  step: StepValue,
  model: Model,
  world: World
) {
  const at = start + model.minute * 60_000;
  const read: string[] = [];
  const woken: string[] = [];
  const { pages, ports } = recorder();

  yield* TestClock.setTime(at);

  applyToWorld(step, world);
  applyToModel(step, model);

  const wanted = expectedWakes(model, world);

  const journal = yield* runAlarmCycle(
    world.journal,
    Effect.succeed(healthy),
    (names) =>
      Effect.sync(() => {
        read.push(...names);

        return names.map((name): DeskWakeSighting => ({
          health: healthOf(
            world.boxes.get(name) ?? {
              live: true,
              retired: false,
              wake: null,
            },
            at
          ),
          name,
        }));
      }),
    settings,
    {
      ...ports,
      deskWake: {
        drops: (seen) =>
          Effect.sync(() => world.drops.filter(({ id }) => !seen.has(id))),
        prepare: (recipient, record) =>
          Effect.succeed({ envelope: sealed(record.messageId), recipient }),
        send: (delivery) =>
          Effect.sync(() => {
            woken.push(delivery.envelope.aad.messageId);
          }),
      },
    }
  ).pipe(quiet);

  expect(read.toSorted()).toEqual([...model.registered].toSorted());
  expect(woken.toSorted()).toEqual(wanted.toSorted());

  for (const id of woken) {
    model.sent.add(id);
  }

  observeInModel(model, world);

  world.journal = yield* Schema.decodeEffect(JournalJson)(
    yield* Schema.encodeEffect(JournalJson)(journal)
  );

  const status = deskWakeStatus(world.journal.wakeOnMail, [], at);

  for (const name of desks) {
    const probe = probeDesk(status, name, at);

    expect(probe.listed).toBe(model.registered.has(name));

    if (probe.listed) {
      expect(probe.healthReadable).toBe(true);
      expect(probe.chainOk).toBe(true);
    }
  }

  expect(pages).toEqual([]);
  model.minute += 1;
});

const command = (step: StepValue): AsyncCommand<Model, World> => ({
  check: () => true,
  run: promisify(
    (model: Model, world: World, done: (problem: Error | null) => void) => {
      Queue.offerUnsafe(
        world.queue,
        cycle(step, model, world).pipe(
          Effect.matchCause({
            onFailure: (cause) => {
              done(new Error("Sleep registration step failed", { cause }));
            },
            onSuccess: () => {
              done(null);
            },
          })
        )
      );
    }
  ),
  toString: () => JSON.stringify(step),
});

it.effect.prop(
  "a slept desk is watched and woken on mail until it wakes, retires or is released, and only registered desks are read",
  {
    steps: Arbitrary.schema(Schema.Array(Step).check(Schema.isMaxLength(24))),
  },
  ({ steps }) =>
    Effect.gen(function* test() {
      const queue = yield* Queue.unbounded<Effect.Effect<void>>();

      yield* Effect.forever(Queue.take(queue).pipe(Effect.flatten)).pipe(
        Effect.forkScoped
      );

      const world: World = {
        boxes: new Map(),
        drops: [],
        journal: emptyJournal,
        queue,
        serial: 0,
      };

      const model: Model = {
        asleep: new Set(),
        minute: 0,
        registered: new Set(),
        sent: new Set(),
      };

      const opening: StepValue[] = [
        { desk: "alpha/desk", kind: "sleep" },
        { desk: "alpha/desk", kind: "exit" },
        { desk: "alpha/desk", kind: "mail" },
        { desk: "alpha/desk", kind: "restore" },
        { desk: "alpha/desk", kind: "ack" },
        { desk: "alpha/desk", kind: "sleep" },
        { desk: "alpha/desk", kind: "exit" },
        { desk: "alpha/desk", kind: "mail" },
        { desk: "alpha/desk", kind: "restore" },
        { desk: "alpha/desk", kind: "ack" },
      ];

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({ model, real: world }),
          [...opening, ...steps].map(command)
        )
      );
    }).pipe(Effect.scoped)
);

const probeId = tid(31 * 1024 + 31 * 32 + 31);

interface CanaryWorld {
  acked: number | null;
  live: boolean;
  oldest: string | null;
  sinceAck: string | null;
}

const canaryHealth = (world: CanaryWorld, at: number): MailboxHealthValue => {
  const wake = (id: string | null) =>
    id === null ? null : { at, id, sender: "did:web:sender.invalid" };

  return {
    complete: true,
    lastAck: world.acked,
    lease: world.live
      ? { expiresAt: at + 60_000, generation: 1, holder: "reader", pane: null }
      : null,
    oldestWake: wake(world.oldest),
    oldestWakeSinceAck: wake(world.sinceAck),
    quietUnacked: 0,
  };
};

const canaryDrop = (serial: number): SleepDropReading => ({
  drop: {
    action: "sleep",
    canary: true,
    id: dropId(serial),
    name: "canary/desk",
  },
  id: dropId(serial),
});

const canaryCycle = (
  journal: AlarmJournalValue,
  world: CanaryWorld,
  at: number,
  ports: Partial<DeskWakePorts<never>>,
  cycles: number[] = []
) => {
  const { ports: base } = recorder();

  return runAlarmCycle(
    journal,
    Effect.succeed(healthy),
    (names, round) =>
      Effect.sync(() => {
        cycles.push(round);
      }).pipe(
        Effect.as(
          names.map((name): DeskWakeSighting => ({
            health: canaryHealth(world, at),
            name,
          }))
        )
      ),
    settings,
    {
      ...base,
      deskWake: {
        drops: (seen) =>
          Effect.succeed(seen.has(dropId(1)) ? [] : [canaryDrop(1)]),
        prepare: (recipient, record) =>
          Effect.succeed({ envelope: sealed(record.messageId), recipient }),
        send: () => Effect.void,
        ...ports,
      },
    }
  ).pipe(quiet);
};

const Reached = Schema.Literals([
  "acked",
  "restored",
  "sent",
  "wanted",
  "lost",
  "unrelated",
]);

const evidence = {
  lost: "never became a wanted wake",
  restored: "did not acknowledge its probe",
  sent: "was not restored",
  unrelated: "did not acknowledge its probe",
  wanted: "desk.wake was not sent",
} as const;

it.effect.prop(
  "the wake canary passes only when its own probe is wanted, sent, restored and acknowledged, and otherwise names the broken link",
  [Reached],
  ([reached]) =>
    Effect.gen(function* test() {
      const probes: string[] = [];
      const sends: string[] = [];
      let at = start;

      const world: CanaryWorld = {
        acked: null,
        live: false,
        oldest: null,
        sinceAck: null,
      };

      const ports: Partial<DeskWakePorts<never>> = {
        prepare: (recipient, record) =>
          reached === "wanted"
            ? Effect.fail(new FleetError({ reason: "Fixture refused" }))
            : Effect.succeed({
                envelope: sealed(record.messageId),
                recipient,
              }),
        probe: (name) =>
          Effect.sync(() => {
            probes.push(name);

            if (reached !== "lost") {
              world.oldest = probeId;
              world.sinceAck = probeId;
            }

            return probeId;
          }),
        send: (delivery) =>
          Effect.sync(() => {
            sends.push(delivery.envelope.aad.messageId);
            world.live = ["acked", "restored", "unrelated"].includes(reached);
          }),
      };

      yield* TestClock.setTime(at);

      let journal = yield* canaryCycle(emptyJournal, world, at, ports);

      expect(probes).toEqual(["canary/desk"]);

      for (const minutes of [1, 2, 3, CANARY_DEADLINE_MS / 60_000 + 2]) {
        at = start + minutes * 60_000;

        if (reached === "acked" && minutes === 3) {
          world.acked = at;
          world.oldest = null;
          world.sinceAck = null;
        }

        if (reached === "unrelated" && minutes === 3) {
          world.acked = at;
          world.oldest = tid(5);
          world.sinceAck = tid(6);
        }

        yield* TestClock.setTime(at);
        journal = yield* canaryCycle(journal, world, at, ports);
      }

      const reading = deskWakeReadings(journal)["mail.wake/canary/desk"];
      const status = deskWakeStatus(journal.wakeOnMail, [], at);

      if (reached === "acked") {
        expect(reading).toEqual({ status: "ok" });
        expect(journal.wakeOnMail?.canary?.lastOk).toBe(start + 3 * 60_000);
        expect(status.canaryFiring).toBe(false);
      } else {
        expect(reading?.status === "firing" && reading.evidence).toContain(
          evidence[reached]
        );
        expect(status.canaryFiring).toBe(true);
      }

      expect(sends.every((id) => id === probeId)).toBe(true);
      expect(probes).toEqual(["canary/desk"]);
    })
);

it.effect.prop(
  "a canary that stays registered but never becomes eligible for a probe warns",
  [Schema.Literals(["awake", "blocked"])],
  ([blocker]) =>
    Effect.gen(function* test() {
      const probes: string[] = [];

      const world: CanaryWorld = {
        acked: null,
        live: blocker === "awake",
        oldest: blocker === "blocked" ? tid(5) : null,
        sinceAck: blocker === "blocked" ? tid(5) : null,
      };

      const ports: Partial<DeskWakePorts<never>> = {
        prepare: () =>
          Effect.fail(new FleetError({ reason: "Fixture refused" })),
        probe: (name) =>
          Effect.sync(() => {
            probes.push(name);

            return probeId;
          }),
      };

      let journal = emptyJournal;

      for (const at of [start, start + CANARY_INTERVAL_MS + 3 * 3_600_000]) {
        yield* TestClock.setTime(at);
        journal = yield* canaryCycle(journal, world, at, ports);
      }

      const reading = deskWakeReadings(journal)["mail.wake/canary/desk"];

      expect(probes).toEqual([]);
      expect(reading?.status === "firing" && reading.evidence).toContain(
        blocker === "awake" ? "lease never lapsed" : "never became eligible"
      );
    })
);

const Expiry = Schema.Literals(["unslept", "asleep", "renewed"]);

it.effect.prop(
  "a registration expires when its desk never sleeps within a day or sleeps a week unrenewed, and a renewed one stays",
  [Expiry],
  ([kind]) =>
    Effect.gen(function* test() {
      const drops: SleepDropReading[] = [
        {
          drop: { action: "sleep", id: dropId(1), name: "alpha/desk" },
          id: dropId(1),
        },
      ];

      const woken: string[] = [];
      let journal = emptyJournal;

      const expiryCycle = (at: number, live: boolean, wake: number | null) => {
        const { ports } = recorder();

        return runAlarmCycle(
          journal,
          Effect.succeed(healthy),
          (names) =>
            Effect.succeed(
              names.map((name): DeskWakeSighting => ({
                health: healthOf({ live, retired: false, wake }, at),
                name,
              }))
            ),
          settings,
          {
            ...ports,
            deskWake: {
              drops: (seen) =>
                Effect.succeed(drops.filter(({ id }) => !seen.has(id))),
              prepare: (recipient, record) =>
                Effect.succeed({
                  envelope: sealed(record.messageId),
                  recipient,
                }),
              send: (delivery) =>
                Effect.sync(() => {
                  woken.push(delivery.envelope.aad.messageId);
                }),
            },
          }
        ).pipe(quiet);
      };

      yield* TestClock.setTime(start);
      journal = yield* expiryCycle(start, kind === "unslept", null);

      const later =
        start + (kind === "unslept" ? SLEEP_ARM_MS : SLEEP_TTL_MS) + 60_000;

      if (kind === "renewed") {
        drops.push({
          drop: { action: "sleep", id: dropId(2), name: "alpha/desk" },
          id: dropId(2),
        });
      }

      yield* TestClock.setTime(later);
      journal = yield* expiryCycle(later, false, 9);

      const { listed } = probeDesk(
        deskWakeStatus(journal.wakeOnMail, [], later),
        "alpha/desk",
        later
      );

      expect(listed).toBe(kind === "renewed");
      expect(woken).toEqual(kind === "renewed" ? [tid(9)] : []);
    })
);

it.effect.prop(
  "a failed wake marks the desk's chain not ok until a later send succeeds",
  [Schema.Literals(["prepare", "send"])],
  ([stage]) =>
    Effect.gen(function* test() {
      let failing = true;
      let journal = emptyJournal;

      const run = (at: number, wake: number) => {
        const { ports } = recorder();
        const failure = new FleetError({ reason: "Fixture refused" });

        return runAlarmCycle(
          journal,
          Effect.succeed(healthy),
          (names) =>
            Effect.succeed(
              names.map((name): DeskWakeSighting => ({
                health: healthOf({ live: false, retired: false, wake }, at),
                name,
              }))
            ),
          settings,
          {
            ...ports,
            deskWake: {
              drops: (seen) =>
                Effect.succeed(
                  seen.has(dropId(1))
                    ? []
                    : [
                        {
                          drop: {
                            action: "sleep" as const,
                            id: dropId(1),
                            name: "alpha/desk",
                          },
                          id: dropId(1),
                        },
                      ]
                ),
              prepare: (recipient, record) =>
                failing && stage === "prepare"
                  ? Effect.fail(failure)
                  : Effect.succeed({
                      envelope: sealed(record.messageId),
                      recipient,
                    }),
              send: () =>
                failing && stage === "send"
                  ? Effect.fail(failure)
                  : Effect.void,
            },
          }
        ).pipe(quiet);
      };

      const chainOk = (at: number) =>
        probeDesk(deskWakeStatus(journal.wakeOnMail, [], at), "alpha/desk", at)
          .chainOk;

      yield* TestClock.setTime(start);
      journal = yield* run(start, 3);
      expect(chainOk(start)).toBe(false);

      failing = false;
      yield* TestClock.setTime(start + 60_000);
      journal = yield* run(start + 60_000, 4);
      expect(chainOk(start + 60_000)).toBe(true);
    })
);

it.prop(
  "the live lookup window reaches every missing name within ceil(n / limit) cycles",
  [
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMaxLength(300)
    ),
    Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 0 })),
    Schema.Int.check(Schema.isBetween({ maximum: 70, minimum: 1 })),
  ],
  ([raw, first, limit]) => {
    const names = [...new Set(raw)];
    const rounds = Math.max(1, Math.ceil(names.length / limit));
    const covered = new Set<string>();

    for (let round = first; round < first + rounds; round += 1) {
      const window = lookupWindow(names, round, limit);

      expect(window.length).toBeLessThanOrEqual(limit);

      for (const name of window) {
        covered.add(name);
      }
    }

    expect(covered).toEqual(new Set(names));
  }
);

it.effect.prop(
  "a journal with an in-flight canary probe written before probes carried a message id decodes, and the canary starts a fresh probe",
  [Schema.Literals(["mailed", "wanted", "sent"])],
  ([stage]) =>
    Effect.gen(function* test() {
      const probes: string[] = [];
      const encoded = yield* Schema.encodeEffect(AlarmJournal)(emptyJournal);

      const journal = yield* Schema.decodeUnknownEffect(AlarmJournal)({
        ...encoded,
        wakeOnMail: {
          canary: {
            name: "canary/desk",
            probe: { at: start - 2 * 3_600_000, stage },
            since: start - 3 * 3_600_000,
          },
          desks: {
            "canary/desk": {
              asleep: true,
              registered: start - 3 * 3_600_000,
            },
          },
          pending: {},
          seen: { [dropId(1)]: start - 3 * 3_600_000 },
          sent: [],
          waiting: {},
        },
      });

      yield* TestClock.setTime(start);

      const next = yield* canaryCycle(
        journal,
        { acked: null, live: false, oldest: null, sinceAck: null },
        start,
        {
          probe: (name) =>
            Effect.sync(() => {
              probes.push(name);

              return probeId;
            }),
        }
      );

      expect(probes).toEqual(["canary/desk"]);
      expect(next.wakeOnMail?.canary?.probe).toEqual({
        at: start,
        messageId: probeId,
        stage: "mailed",
      });
    })
);

it.effect.prop(
  "each desk-wake collection reads the next lookup window, however close together the collections run",
  [Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 }))],
  ([count]) =>
    Effect.gen(function* test() {
      const cycles: number[] = [];

      const world: CanaryWorld = {
        acked: null,
        live: true,
        oldest: null,
        sinceAck: null,
      };

      let journal = emptyJournal;

      yield* TestClock.setTime(start);

      for (let index = 0; index < count; index += 1) {
        journal = yield* canaryCycle(journal, world, start, {}, cycles);
      }

      expect(cycles).toEqual(
        Array.from({ length: count }, (_, index) => index)
      );
    })
);
