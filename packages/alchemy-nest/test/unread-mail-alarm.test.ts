import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { STRANDED_MAIL_MS } from "../../../stacks/nest/alarm-stranded.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import { AlarmJournal, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmPorts, Delivery } from "../../../stacks/nest/alarm.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";
import * as Defs from "../../lexicon/src/defs.ts";
import { healthy, MINUTE, recorder, runTicks } from "./maintenance-fixtures.ts";

const at = 1_800_000_000_000;

const DAY = 24 * 60 * MINUTE;

const RENOTIFY = 120 * MINUTE;

const NAME = "reader-a";

const KEYS = [`mail.stranded/${NAME}`, `mail.owner/${NAME}`] as const;

type Read =
  | "blind"
  | "blind-acked"
  | "blind-drained"
  | "blind-failed"
  | "blind-fresh"
  | "blind-partial"
  | "drained"
  | "failed"
  | "missed"
  | "waiting";

const isBlind = (read: Read) => read.startsWith("blind");

const isFailed = (read: Read) => read.endsWith("failed");

const mailSince = (now: number, read: Read) => {
  if (read === "blind-fresh") {
    return now - MINUTE;
  }

  return read === "blind" || read === "blind-acked" || read === "waiting"
    ? at - STRANDED_MAIL_MS - 1
    : null;
};

const wake = (since: number | null) =>
  since === null
    ? null
    : { at: since, id: "fixture-id", sender: "sender-invalid" };

const sighting = (
  now: number,
  read: Exclude<Read, "missed">,
  name = NAME
): typeof WakeSighting.Type => ({
  ...(isBlind(read) ? undefined : { alive: true, session: "session-invalid" }),
  configured: true,
  health: isFailed(read)
    ? null
    : {
        complete: read !== "blind-partial",
        lastAck: null,
        lease: {
          expiresAt: now + MINUTE,
          generation: 1,
          holder: "session-invalid",
          pane: null,
        },
        oldestWake: wake(mailSince(now, read)),
        ...(read === "blind-acked" ? { oldestWakeSinceAck: null } : undefined),
        quietUnacked: 0,
      },
  lastTurnAt: at - STRANDED_MAIL_MS - 1,
  name,
  owner: "reader-owner",
  retired: isFailed(read) ? null : false,
  unackedMinutes: 15,
});

const tick = (
  now: number,
  read: Read,
  others: readonly string[] = [],
  partial = isBlind(read)
) => ({
  at: now,
  facts: {
    ...healthy,
    readers: { complete: !partial, seen: [] },
    wakes: [
      ...(read === "missed" ? [] : [sighting(now, read)]),
      ...others.map((name) => sighting(now, "waiting", name)),
    ],
  },
});

const Unchecked = Schema.Literals([
  "blind",
  "blind-failed",
  "blind-fresh",
  "blind-partial",
  "failed",
  "missed",
]);

it.effect.prop(
  "reads that fail, miss a name or cannot see its reader neither clear, drop nor repeat a firing mail alarm; the next good read decides, even while another host cannot be read",
  {
    good: Schema.Literals([
      "blind-acked",
      "blind-drained",
      "drained",
      "waiting",
    ]),
    partial: Schema.Boolean,
    reads: Schema.Array(Unchecked).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20)
    ),
  },
  ({ good, partial, reads }) =>
    Effect.gen(function* heldThroughFailures() {
      const { ports, sent } = recorder();
      const drained = good !== "waiting";

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting", [], partial)],
        ports
      );

      expect(sent.map(({ key }) => key).toSorted()).toEqual(KEYS.toSorted());
      sent.length = 0;

      const held = yield* runTicks(
        firing,
        reads.map((read, index) => tick(at + (index + 1) * MINUTE, read)),
        ports
      );

      expect(sent).toEqual([]);

      for (const key of KEYS) {
        expect(held.alarms[key]).toEqual(firing.alarms[key]);
      }

      yield* runTicks(
        held,
        [
          tick(
            at + (reads.length + 1) * MINUTE,
            good,
            [],
            partial || isBlind(good)
          ),
        ],
        ports
      );

      expect(sent).toHaveLength(drained ? KEYS.length : 0);
      expect(new Set(sent.map(({ key }) => key))).toEqual(
        new Set(drained ? KEYS : [])
      );
      expect(sent.every(({ text }) => text.startsWith("✅"))).toBe(true);
    })
);

it.effect.prop(
  "a mail alarm nobody could check for a day after its last warning expires without a notice, whatever another name's reads say",
  {
    other: Schema.Boolean,
    read: Unchecked,
    reminded: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 0 })),
  },
  ({ other, read, reminded }) =>
    Effect.gen(function* expires() {
      const { ports, sent } = recorder();
      const others = other ? ["reader-b"] : [];
      const last = at + reminded * RENOTIFY;

      const firing = yield* runTicks(
        emptyJournal,
        [
          ...Array.from({ length: reminded + 1 }, (_, index) =>
            tick(at + index * RENOTIFY, "waiting")
          ),
          tick(last + DAY - 1, read, others),
        ],
        ports
      );

      for (const key of KEYS) {
        expect(firing.alarms[key]?.value).toBe("firing");
        expect(firing.alarms[key]?.context.lastSent).toBe(last);
      }

      const seen = yield* runTicks(
        firing,
        [tick(last + DAY, "waiting")],
        ports
      );

      sent.length = 0;

      const expired = yield* runTicks(
        firing,
        [tick(last + DAY, read, others)],
        ports
      );

      for (const key of KEYS) {
        expect(seen.alarms[key]?.context.since).toBe(at);
        expect(expired.alarms[key]?.value ?? "ok").toBe("ok");
        expect(sent.map((notice) => notice.key)).not.toContain(key);
      }
    })
);

it.effect.prop(
  "a reader with no heartbeat retires its alarm at once when every host was read or heartbeats are off",
  {
    minutes: Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 1 })),
    off: Schema.Boolean,
  },
  ({ minutes, off }) =>
    Effect.gen(function* closed() {
      const { ports, sent } = recorder();

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting")],
        ports
      );

      sent.length = 0;
      const gone = tick(at + minutes * MINUTE, "blind");

      const retired = yield* runTicks(
        firing,
        [
          {
            ...gone,
            facts: {
              ...gone.facts,
              readers: off ? null : { complete: true, seen: [] },
            },
          },
        ],
        ports
      );

      for (const key of KEYS) {
        expect(retired.alarms[key]?.value ?? "ok").toBe("ok");
      }

      expect(sent).toEqual([]);
    })
);

it.effect.prop(
  "a configured reader that is absent still pages while its host cannot be read",
  {
    minutes: Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 16 })),
    unread: Schema.Boolean,
  },
  ({ minutes, unread }) =>
    Effect.gen(function* absent() {
      const { pages, ports, sent } = recorder();
      const { health, ...seen } = sighting(at, "blind");

      const facts = {
        ...healthy,
        readers: { complete: !unread, seen: [] },
        wakes: [
          {
            ...seen,
            health: health && {
              ...health,
              lease: null,
              oldestUndeliveredAt: at - minutes * MINUTE,
              undelivered: 1,
            },
            page: true,
          },
        ],
      };

      yield* runTicks(
        emptyJournal,
        [
          { at, facts },
          { at: at + 11 * MINUTE, facts },
        ],
        ports
      );

      expect(sent.map(({ key }) => key)).toEqual([`reader.absent/${NAME}`]);
      expect(pages).toHaveLength(1);
    })
);

const Queued = Schema.fromJsonString(AlarmJournal);

const owned = (step: ReturnType<typeof tick>, moved: boolean) => ({
  ...step,
  facts: {
    ...step.facts,
    wakes: step.facts.wakes.map((item) => ({
      ...item,
      owner: moved ? "next-owner" : item.owner,
    })),
  },
});

const keysOf = (told: ReadonlySet<string>) =>
  new Set([...told].map((item) => item.split(" ")[0]));

const envelopeOf = Schema.decodeUnknownEffect(Defs.EncryptedEnvelope)({
  aad: {
    messageId: "2222222222222",
    recipientDid: "did:web:observer.invalid",
    recipientKeyId: "did:web:observer.invalid#encryption",
    senderDid: "did:web:operator.invalid",
  },
  ciphertext: { $bytes: "AQ==" },
  enc: { $bytes: "AQ==" },
  suite: { aeadId: 0, kdfId: 0, kemId: 0 },
  version: 1,
});

const Stage = Schema.Literals(["prepare", "send"]);

const flaky = Effect.fn("Test.flaky")(function* flaky(
  broken: typeof Stage.Type
) {
  const envelope = yield* envelopeOf;
  const gone = new Set<string>();
  const outage = { on: false };
  const sent: (typeof Delivery.Type)[] = [];
  const failures = { count: 0 };

  const gate = (stage: typeof broken) =>
    Effect.suspend(() =>
      outage.on && stage === broken
        ? Effect.fail(new FleetError({ reason: "Fixture outage" }))
        : Effect.void
    );

  const ports: AlarmPorts<never> = {
    prepare: (key, recipients, text, over) =>
      gate("prepare").pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const known = recipients.filter((name) => !gone.has(name));

            return known.length === 0 && !over
              ? Effect.fail(new FleetError({ reason: "Fixture unresolved" }))
              : Effect.succeed(
                  known.map((recipient) => ({ envelope, key, recipient, text }))
                );
          })
        )
      ),
    save: () => Effect.void,
    send: (delivery) =>
      gate("send").pipe(
        Effect.andThen(
          Effect.sync(() => {
            sent.push(delivery);
          })
        )
      ),
    unavailable: Effect.sync(() => {
      failures.count += 1;
    }),
  };

  return { failures, gone, outage, ports, sent };
});

it.effect.prop(
  "an all-clear that could not be sent waits for a good read, and is dropped after a day, or for the people its alarm warns again",
  {
    again: Schema.Literals(["blind-drained", "drained", "waiting"]),
    broken: Stage,
    minutes: Schema.Union([
      Schema.Literals([1, 1439, 1440]),
      Schema.Int.check(Schema.isBetween({ maximum: 4000, minimum: 1 })),
    ]),
    moved: Schema.Boolean,
    waits: Schema.NonEmptyArray(Unchecked),
    warned: Schema.Boolean,
  },
  ({ again, broken, minutes, moved, waits, warned }) =>
    Effect.gen(function* lateClear() {
      const { outage, ports, sent } = yield* flaky(broken);
      outage.on = !warned;

      const firing = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting")],
        ports
      );

      expect(sent.length > 0).toBe(warned);
      sent.length = 0;
      outage.on = true;

      const cleared = yield* runTicks(
        firing,
        [tick(at + MINUTE, "drained"), tick(at + 2 * MINUTE, "missed")],
        ports
      );

      expect(cleared.notices.length + cleared.pending.length).toBeGreaterThan(
        0
      );
      outage.on = false;

      const waited = yield* runTicks(
        yield* Schema.encodeEffect(Queued)(cleared).pipe(
          Effect.flatMap(Schema.decodeEffect(Queued))
        ),
        waits.map((read, index) =>
          tick(
            at +
              2 * MINUTE +
              Math.floor((minutes * MINUTE * (index + 1)) / waits.length),
            read
          )
        ),
        ports
      );

      expect(sent).toEqual([]);

      const late = minutes >= 24 * 60;

      expect(waited.notices.length + waited.pending.length === 0).toBe(late);

      const settled = yield* runTicks(
        waited,
        [owned(tick(at + (minutes + 2) * MINUTE, again), moved)],
        ports
      );

      const clears = new Set<string>();
      const fires = new Set<string>();

      for (const { key, recipient, text = "" } of sent) {
        const told = text.startsWith("✅") ? clears : fires;

        expect(told).not.toContain(`${key} ${recipient}`);
        told.add(`${key} ${recipient}`);
      }

      expect(settled.notices).toEqual([]);
      expect(settled.pending).toEqual([]);

      if (again === "waiting") {
        expect(clears).toEqual(
          new Set(
            moved && !late ? KEYS.map((key) => `${key} reader-owner`) : []
          )
        );
      } else {
        expect(keysOf(clears)).toEqual(new Set(late ? [] : KEYS));
      }

      expect(keysOf(fires)).toEqual(
        new Set(again === "waiting" || !(warned || late) ? KEYS : [])
      );
    })
);

it.effect.prop(
  "an outage of over a day drops queued mail all-clears and keeps every other alarm's, even when mail fires again",
  { broken: Stage, days: Schema.Literals([1, 2, 30]) },
  ({ broken, days }) =>
    Effect.gen(function* otherAlarms() {
      const { outage, ports, sent } = yield* flaky(broken);
      outage.on = true;

      const queued = yield* runTicks(
        {
          ...emptyJournal,
          notices: (
            [KEYS[0], "client.drift", "backup.sessions-index"] as const
          ).map((key) => ({
            incident: at - MINUTE,
            key,
            kind: "clear" as const,
            recipients: ["observer-invalid"],
            text: `✅ ${key}`,
          })),
        },
        [
          tick(at, "missed"),
          tick(at + days * DAY, "missed"),
          tick(at + days * DAY + MINUTE, "waiting"),
        ],
        ports
      );

      outage.on = false;
      yield* runTicks(
        queued,
        [tick(at + days * DAY + 2 * MINUTE, "missed")],
        ports
      );

      expect(sent.map(({ key }) => key)).toEqual([
        "client.drift",
        "backup.sessions-index",
      ]);
    })
);

it.effect.prop(
  "an owner who left before their all-clear could be sent never holds up the next owner's warning or all-clear",
  { outage: Schema.Boolean },
  ({ outage: failing }) =>
    Effect.gen(function* departedOwner() {
      const { failures, gone, outage, ports, sent } = yield* flaky("prepare");

      const warned = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting")],
        ports
      );

      const before = new Set(sent.map(({ recipient }) => recipient));

      sent.length = 0;
      outage.on = failing;
      gone.add("reader-owner");

      const stuck = yield* runTicks(
        warned,
        [tick(at + MINUTE, "drained")],
        ports
      );

      expect(stuck.notices.length > 0).toBe(failing);
      sent.length = 0;
      failures.count = 0;
      outage.on = false;

      const told = (mark: string) =>
        new Set(
          sent.flatMap(({ key, recipient, text = "" }) =>
            text.startsWith(mark) ? [`${key} ${recipient}`] : []
          )
        );

      const expected = new Set([
        `${KEYS[1]} next-owner`,
        ...[...before, "next-owner"].flatMap((name) =>
          name === "reader-owner" ? [] : [`${KEYS[0]} ${name}`]
        ),
      ]);

      const again = yield* runTicks(
        stuck,
        [owned(tick(at + 2 * MINUTE, "waiting"), true)],
        ports
      );

      expect(told("🚨")).toEqual(expected);
      expect(told("✅")).toEqual(new Set());

      const over = yield* runTicks(
        again,
        [owned(tick(at + 3 * MINUTE, "drained"), true)],
        ports
      );

      expect(told("✅")).toEqual(expected);
      expect(over.notices).toEqual([]);
      expect(failures.count).toBe(0);
    })
);

const NAMES = ["a", "b", "c"];

const People = Schema.Literals(["a", "b", "c", "ab", "ac", "bc", "abc"]);

const queuedFor = (queue: readonly (typeof People.Type)[]) =>
  queue.map((people, index) => ({
    incident: at + index,
    key: "client.drift" as const,
    kind: "fire" as const,
    recipients: NAMES.filter((name) => people.includes(name)),
    text: `${index}`,
  }));

const Queue = Schema.Array(People).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(6)
);

const owedAfter = (
  queue: readonly (typeof People.Type)[],
  away: typeof People.Type
) => {
  const owed = new Map<string, string[]>();

  for (const [index, people] of queue.entries()) {
    const ready = NAMES.filter(
      (name) => people.includes(name) && !owed.has(name)
    );

    if (ready.every((name) => away.includes(name))) {
      for (const name of ready) {
        owed.set(name, []);
      }
    }

    for (const [name, texts] of owed) {
      if (people.includes(name)) {
        texts.push(`${index}`);
      }
    }
  }

  return owed;
};

it.effect.prop(
  "nobody waits on another person: whoever can be reached gets their queued messages in order at once, and whoever was held gets theirs when they are back",
  {
    away: People,
    queue: Queue,
  },
  ({ away, queue }) =>
    Effect.gen(function* perPerson() {
      const { gone, ports, sent } = yield* flaky("prepare");
      const owed = owedAfter(queue, away);

      const received = (name: string) =>
        sent.flatMap(({ recipient, text }) =>
          recipient === name ? [text] : []
        );

      for (const name of NAMES) {
        if (away.includes(name)) {
          gone.add(name);
        }
      }

      const waiting = yield* runTicks(
        {
          ...emptyJournal,
          notices: queuedFor(queue),
        },
        [tick(at + MINUTE, "missed")],
        ports
      );

      for (const name of NAMES) {
        expect(received(name)).toEqual(
          queue.flatMap((people, index) =>
            people.includes(name) && !gone.has(name) ? [`${index}`] : []
          )
        );
      }

      sent.length = 0;
      gone.clear();

      const settled = yield* runTicks(
        waiting,
        [tick(at + 2 * MINUTE, "missed")],
        ports
      );

      for (const name of NAMES) {
        expect(received(name)).toEqual(owed.get(name) ?? []);
      }

      expect(settled.notices).toEqual([]);
    })
);

it.effect.prop(
  "one failed attempt to prepare a message costs nobody a message, a repeat or the order",
  {
    failed: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
    queue: Queue,
  },
  ({ failed, queue }) =>
    Effect.gen(function* oneBlip() {
      const { ports, sent } = yield* flaky("prepare");
      let calls = 0;

      yield* runTicks(
        { ...emptyJournal, notices: queuedFor(queue) },
        [tick(at + MINUTE, "missed"), tick(at + 2 * MINUTE, "missed")],
        {
          ...ports,
          prepare: (key, recipients, text, over) =>
            Effect.suspend(() => {
              calls += 1;

              return calls === failed
                ? Effect.fail(new FleetError({ reason: "Fixture blip" }))
                : ports.prepare(key, recipients, text, over);
            }),
        }
      );

      for (const name of NAMES) {
        expect(
          sent.flatMap(({ recipient, text }) =>
            recipient === name ? [text] : []
          )
        ).toEqual(
          queue.flatMap((people, index) =>
            people.includes(name) ? [`${index}`] : []
          )
        );
      }
    })
);

it.effect.prop(
  "a warning that is still true and reaches nobody keeps failing until someone can be reached",
  { cycles: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 })) },
  ({ cycles }) =>
    Effect.gen(function* unreachableWarning() {
      const { failures, gone, ports, sent } = yield* flaky("prepare");
      gone.add("reader-owner");

      const held = yield* runTicks(
        emptyJournal,
        Array.from({ length: cycles }, (_, index) =>
          tick(at + index * MINUTE, "waiting")
        ),
        ports
      );

      expect(failures.count).toBe(cycles);
      expect(sent.map(({ recipient }) => recipient)).not.toContain(
        "reader-owner"
      );
      gone.clear();

      const settled = yield* runTicks(
        held,
        [tick(at + cycles * MINUTE, "waiting")],
        ports
      );

      expect(settled.notices).toEqual([]);
      expect(sent.map(({ recipient }) => recipient)).toContain("reader-owner");
    })
);

it.effect.prop(
  "someone who left before their old warning could be sent never fails a later cycle",
  { cycles: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 })) },
  ({ cycles }) =>
    Effect.gen(function* unsentWarning() {
      const { failures, gone, outage, ports, sent } = yield* flaky("prepare");

      outage.on = true;

      const queued = yield* runTicks(
        emptyJournal,
        [tick(at, "waiting"), tick(at + MINUTE, "drained")],
        ports
      );

      expect(sent).toEqual([]);
      expect(
        new Set(
          queued.notices.flatMap(({ kind, recipients }) =>
            recipients.includes("reader-owner") ? [kind] : []
          )
        )
      ).toEqual(new Set(["clear", "fire"]));

      outage.on = false;
      gone.add("reader-owner");
      failures.count = 0;

      const settled = yield* runTicks(
        queued,
        Array.from({ length: cycles }, (_, index) =>
          owned(tick(at + (index + 2) * MINUTE, "waiting"), true)
        ),
        ports
      );

      expect(settled.notices).toEqual([]);
      expect(failures.count).toBe(0);
      expect(sent.map(({ recipient }) => recipient)).toContain("next-owner");
    })
);
