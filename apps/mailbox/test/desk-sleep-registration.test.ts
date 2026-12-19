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
  deskWakeStatus,
} from "../../../stacks/nest/alarm-desk-wake.ts";
import type { DeskWakeSighting } from "../../../stacks/nest/alarm-desk-wake.ts";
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

const Reached = Schema.Literals(["acked", "sent", "wanted", "lost"]);

const evidence = {
  lost: "never became a wanted wake",
  sent: "did not wake and acknowledge",
  wanted: "desk.wake was not sent",
} as const;

it.effect.prop(
  "the wake canary mails a sleeping canary, clears when it acknowledges and names the broken link when it does not",
  [Reached],
  ([reached]) =>
    Effect.gen(function* test() {
      const canary = "canary/desk";
      const probes: string[] = [];
      let at = start;
      let acked: number | null = null;
      let wake: number | null = null;
      let live = false;
      const { ports } = recorder();

      const run = (journal: AlarmJournalValue) =>
        runAlarmCycle(
          journal,
          Effect.succeed(healthy),
          (names) =>
            Effect.succeed(
              names.map((name): DeskWakeSighting => ({
                health: {
                  ...healthOf({ live, retired: false, wake }, at),
                  lastAck: acked,
                },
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
                            canary: true as const,
                            id: dropId(1),
                            name: canary,
                          },
                          id: dropId(1),
                        },
                      ]
                ),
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
                  wake = reached === "lost" ? null : 7;
                }),
              send: () =>
                Effect.sync(() => {
                  if (reached === "acked") {
                    live = true;
                    acked = at;
                    wake = null;
                  }
                }),
            },
          }
        ).pipe(quiet);

      yield* TestClock.setTime(at);

      let journal = yield* run(emptyJournal);

      expect(probes).toEqual([canary]);

      for (const minutes of [1, 2, 3, CANARY_DEADLINE_MS / 60_000 + 2]) {
        at = start + minutes * 60_000;
        yield* TestClock.setTime(at);
        journal = yield* run(journal);
      }

      const reading = deskWakeReadings(journal)[`mail.wake/${canary}`];

      if (reached === "acked") {
        expect(reading).toEqual({ status: "ok" });
        expect(journal.wakeOnMail?.canary?.lastOk).toBeDefined();
        expect(journal.wakeOnMail?.canary?.probe).toBeUndefined();
      } else {
        expect(reading?.status).toBe("firing");
        expect(reading?.status === "firing" && reading.evidence).toContain(
          evidence[reached]
        );
      }

      expect(probes).toEqual([canary]);
    })
);
