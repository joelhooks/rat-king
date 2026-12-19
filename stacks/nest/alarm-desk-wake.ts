import { Console, DateTime, Effect, Option, Schema } from "effect";

import { EncryptedEnvelope } from "../../packages/lexicon/src/defs.ts";
import * as Wake from "../../packages/lexicon/src/desk.wake.ts";
import type { MailboxHealthValue } from "../../packages/mailbox-client/src/health.ts";
import {
  READ_FRESH_MS,
  sleepDropIssuedAt,
} from "../../packages/ratking-client/src/desk-wake.ts";
import type { DeskWakeStatusValue } from "../../packages/ratking-client/src/desk-wake.ts";
import { AlarmReading } from "./alarm-config.ts";
import type { AlarmReadingValue, AlarmSettingsValue } from "./alarm-config.ts";
import { SLEEP_DROP_MAX_AGE_MS } from "./alarm-desk-sleep.ts";
import type { SleepDropReading } from "./alarm-desk-sleep.ts";
import type { FleetError } from "./stage-config.ts";

export const CANARY_INTERVAL_MS = 6 * 3_600_000;

export const CANARY_DEADLINE_MS = 20 * 60_000;

export const CANARY_RESLEEP_GRACE_MS = 2 * 3_600_000;

const DESK_MEMORY_MS = 7 * 86_400_000;

const Pending = Schema.Struct({
  envelope: EncryptedEnvelope,
  recipient: Schema.String,
});

const Wait = Schema.Struct({
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  since: Schema.Finite,
});

const Desk = Schema.Struct({
  asleep: Schema.optionalKey(Schema.Literal(true)),
  lastSent: Schema.optionalKey(Schema.Finite),
  lastWanted: Schema.optionalKey(Schema.Finite),
  read: Schema.optionalKey(
    Schema.Struct({ at: Schema.Finite, ok: Schema.Boolean })
  ),
  registered: Schema.optionalKey(Schema.Finite),
});

type DeskValue = typeof Desk.Type;

const Probe = Schema.Struct({
  at: Schema.Finite,
  broken: Schema.optionalKey(Schema.Literal(true)),
  stage: Schema.Literals(["mailed", "wanted", "sent"]),
});

const Canary = Schema.Struct({
  lastOk: Schema.optionalKey(Schema.Finite),
  name: Schema.String,
  probe: Schema.optionalKey(Probe),
  since: Schema.Finite,
});

type CanaryValue = typeof Canary.Type;

export const DeskWakeState = Schema.Struct({
  canary: Schema.optionalKey(Canary),
  clear: Schema.optionalKey(Schema.Array(Schema.String)),
  desks: Schema.optionalKey(Schema.Record(Schema.String, Desk)),
  pending: Schema.Record(Schema.String, Pending),
  readings: Schema.optionalKey(Schema.Record(Schema.String, AlarmReading)),
  seen: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  sent: Schema.Array(Schema.String),
  waiting: Schema.Record(Schema.String, Wait),
});

type State = typeof DeskWakeState.Type;

export type DeskWakeStateValue = State;

export const emptyDeskWake: State = { pending: {}, sent: [], waiting: {} };

export type PendingWake = typeof Pending.Type;

export interface DeskWakePorts<R> {
  readonly prepare: (
    waker: string,
    record: typeof Wake.Main.Encoded
  ) => Effect.Effect<PendingWake, FleetError, R>;
  readonly send: (pending: PendingWake) => Effect.Effect<void, FleetError, R>;
  readonly drops?: (
    seen: ReadonlySet<string>,
    now: number
  ) => Effect.Effect<readonly SleepDropReading[], never, R>;
  readonly probe?: (
    name: string,
    text: string
  ) => Effect.Effect<void, FleetError, R>;
}

type Configured = NonNullable<AlarmSettingsValue["wakeOnMail"]>;

export const wakeWanted = (health: MailboxHealthValue | null, now: number) =>
  health === null ||
  health.retired === true ||
  (health.lease !== null && health.lease.expiresAt > now)
    ? undefined
    : health.oldestWakeSinceAck?.id;

const leaseLive = (health: MailboxHealthValue, now: number) =>
  health.lease !== null && health.lease.expiresAt > now;

const recordOf = (
  name: string,
  wake: NonNullable<MailboxHealthValue["oldestWakeSinceAck"]>
): typeof Wake.Main.Encoded => ({
  $type: Wake.RecordMetadata.collection,
  messageId: wake.id,
  name,
  recordedAt: DateTime.formatIso(DateTime.makeUnsafe(wake.at)),
  ...(wake.seq === undefined ? undefined : { seq: wake.seq }),
  wake: true,
});

const readingOf = (wait: typeof Wait.Type, now: number): AlarmReadingValue =>
  wait.attempts >= 3 && now - wait.since > 30 * 60_000
    ? {
        evidence: `Desk still needs waking after ${wait.attempts} send attempts`,
        severity: "warn",
        status: "firing",
      }
    : { status: "ok" };

export type DeskWakeSighting = { readonly name: string } & (
  | { readonly health: MailboxHealthValue | null; readonly unavailable?: never }
  | { readonly health: null; readonly unavailable: "directory" }
);

type DeskWakeAction =
  | "wanted"
  | "sent"
  | "send_failed"
  | "prepare_failed"
  | "read_unavailable"
  | "registered"
  | "released"
  | "drop_refused"
  | "woke"
  | "retired"
  | "canary_mailed"
  | "canary_failed"
  | "canary_ok"
  | "canary_broken";

const logDeskWake = (action: DeskWakeAction, name: string, reason?: string) =>
  Console.log(JSON.stringify({ action, name, reason, source: "desk_wake" }));

interface Log {
  readonly action: DeskWakeAction;
  readonly name: string;
  readonly reason?: string;
}

const writeLogs = (logs: readonly Log[]) =>
  Effect.forEach(
    logs,
    ({ action, name, reason }) => logDeskWake(action, name, reason),
    { discard: true }
  );

const withoutRegistration = ({
  asleep: _asleep,
  registered: _registered,
  ...rest
}: DeskValue): DeskValue => rest;

const withCanary = (state: State, canary: CanaryValue | undefined): State => {
  const { canary: _previous, ...rest } = state;

  return canary === undefined ? rest : { ...rest, canary };
};

interface DropStep {
  readonly canary: CanaryValue | undefined;
  readonly log: Log;
}

const applyDrop = (
  state: State,
  desks: Map<string, DeskValue>,
  reading: SleepDropReading,
  now: number
): DropStep => {
  if ("refused" in reading) {
    return {
      canary: state.canary,
      log: {
        action: "drop_refused",
        name: reading.id,
        reason: reading.refused,
      },
    };
  }

  const { drop } = reading;
  const desk = desks.get(drop.name) ?? {};

  if (drop.action === "release") {
    desks.set(drop.name, withoutRegistration(desk));

    return {
      canary: state.canary?.name === drop.name ? undefined : state.canary,
      log: { action: "released", name: drop.name },
    };
  }

  desks.set(drop.name, { ...withoutRegistration(desk), registered: now });

  return {
    canary:
      drop.canary === true && state.canary?.name !== drop.name
        ? { name: drop.name, since: now }
        : state.canary,
    log: { action: "registered", name: drop.name },
  };
};

export const applySleepDrops = (
  state: State,
  readings: readonly SleepDropReading[],
  now: number
) => {
  const desks = new Map(Object.entries(state.desks ?? {}));

  const seen = new Map(
    Object.entries(state.seen ?? {}).filter(
      ([, issued]) => now - issued <= SLEEP_DROP_MAX_AGE_MS + 3_600_000
    )
  );

  const logs: Log[] = [];
  const clear = new Set(state.clear);
  let current = state;

  for (const reading of readings) {
    seen.set(reading.id, sleepDropIssuedAt(reading.id));

    const applied = applyDrop(current, desks, reading, now);

    logs.push(applied.log);
    current = withCanary(current, applied.canary);

    if (applied.log.action === "released") {
      clear.add(applied.log.name);
    }
  }

  return {
    logs,
    state: {
      ...current,
      ...(clear.size === 0 ? undefined : { clear: [...clear] }),
      desks: Object.fromEntries(desks),
      seen: Object.fromEntries(seen),
    },
  };
};

export const wakeNames = (configured: Configured, state: State) => [
  ...new Set([
    ...configured.map(({ name }) => name),
    ...Object.entries(state.desks ?? {}).flatMap(([name, desk]) =>
      desk.registered === undefined ? [] : [name]
    ),
  ]),
];

export const readNames = (configured: Configured, state: State) => [
  ...new Set([
    ...wakeNames(configured, state),
    ...(state.canary === undefined ? [] : [state.canary.name]),
  ]),
];

interface RegistrationStep {
  readonly desk: DeskValue;
  readonly log?: DeskWakeAction;
}

const observeRegistration = (
  desk: DeskValue,
  health: MailboxHealthValue,
  now: number
): RegistrationStep => {
  if (desk.registered === undefined) {
    return { desk };
  }

  if (health.retired === true) {
    return { desk: withoutRegistration(desk), log: "retired" };
  }

  if (!leaseLive(health, now)) {
    return { desk: { ...desk, asleep: true } };
  }

  return desk.asleep === true
    ? { desk: withoutRegistration(desk), log: "woke" }
    : { desk };
};

interface Inspection {
  readonly desks: Map<string, DeskValue>;
  readonly health: Map<string, MailboxHealthValue>;
  readonly logs: Log[];
  readonly readings: Record<string, AlarmReadingValue>;
  readonly requests: Map<
    string,
    { name: string; record: typeof Wake.Main.Encoded; waker: string }
  >;
  readonly waiting: Map<string, typeof Wait.Type>;
}

const unreadEvidence = (sighting: DeskWakeSighting | undefined) =>
  sighting?.unavailable === "directory"
    ? "Desk wake name not in the alarm directory"
    : "Desk wake nameHealth read unavailable";

type Waking = { readonly waker: string | undefined } | null;

const inspectDesk = (
  name: string,
  waking: Waking,
  sighting: DeskWakeSighting | undefined,
  state: State,
  now: number,
  out: Inspection
) => {
  const health = sighting?.health ?? null;
  const desk = out.desks.get(name) ?? {};
  const read = { read: { at: now, ok: health !== null } };

  if (health === null) {
    out.desks.set(name, { ...desk, ...read });

    const previous = state.waiting[name];

    if (previous !== undefined) {
      out.waiting.set(name, previous);
    }

    const evidence = unreadEvidence(sighting);

    out.logs.push({ action: "read_unavailable", name, reason: evidence });
    out.readings[`mail.wake/${name}`] = { evidence, status: "unknown" };

    return;
  }

  out.health.set(name, health);

  const observed = observeRegistration({ ...desk, ...read }, health, now);

  out.desks.set(name, observed.desk);

  if (observed.log !== undefined) {
    out.logs.push({ action: observed.log, name });
  }

  const wake = health.oldestWakeSinceAck ?? null;
  const id = wakeWanted(health, now);

  if (waking === null || wake === null || id === undefined) {
    out.readings[`mail.wake/${name}`] = { status: "ok" };

    return;
  }

  out.waiting.set(name, state.waiting[name] ?? { attempts: 0, since: now });

  if (!state.sent.includes(id) && !out.requests.has(id)) {
    out.requests.set(id, {
      name,
      record: recordOf(name, wake),
      waker: waking.waker ?? "mischief/worker",
    });
  }
};

const inspectDesks = (
  configured: Configured,
  sightings: readonly DeskWakeSighting[] | null,
  state: State,
  now: number
) => {
  const seen = new Map(sightings?.map((sighting) => [sighting.name, sighting]));
  const wakers = new Map(configured.map((desk) => [desk.name, desk.waker]));
  const wakeSet = new Set(wakeNames(configured, state));

  const names = readNames(configured, state);
  const cleared = new Set(state.clear);

  const out: Inspection = {
    desks: new Map(Object.entries(state.desks ?? {})),
    health: new Map(),
    logs: [],
    readings: {},
    requests: new Map(),
    waiting: new Map(
      Object.entries(state.waiting).filter(
        ([name]) => !names.includes(name) && !cleared.has(name)
      )
    ),
  };

  for (const name of cleared) {
    if (!names.includes(name)) {
      out.readings[`mail.wake/${name}`] = { status: "ok" };
    }
  }

  for (const name of names) {
    inspectDesk(
      name,
      wakeSet.has(name) ? { waker: wakers.get(name) } : null,
      seen.get(name),
      state,
      now,
      out
    );
  }

  return out;
};

const canaryEvidence: Record<typeof Probe.Type.stage, string> = {
  mailed:
    "Wake canary mail never became a wanted wake: check the sleep registration and the alarm's health read",
  sent: "desk.wake was sent but the canary did not wake and acknowledge: check the Mischief postbox, desk host and Muster restore",
  wanted:
    "The canary's wake was wanted but desk.wake was not sent: check the alarm's waker delivery",
};

const withoutProbe = ({ probe: _probe, ...rest }: CanaryValue): CanaryValue =>
  rest;

interface ProbeStep {
  readonly canary: CanaryValue;
  readonly log?: Log;
  readonly reading: AlarmReadingValue;
}

const advanceProbe = (
  canary: CanaryValue,
  probe: typeof Probe.Type,
  desk: DeskValue,
  health: MailboxHealthValue | undefined,
  now: number
): ProbeStep => {
  if (
    health?.lastAck !== null &&
    health?.lastAck !== undefined &&
    health.lastAck >= probe.at
  ) {
    return {
      canary: { ...withoutProbe(canary), lastOk: now },
      log: { action: "canary_ok", name: canary.name },
      reading: { status: "ok" },
    };
  }

  let { stage } = probe;

  if ((desk.lastWanted ?? 0) >= probe.at && stage === "mailed") {
    stage = "wanted";
  }

  if ((desk.lastSent ?? 0) >= probe.at) {
    stage = "sent";
  }

  const next = { ...canary, probe: { ...probe, stage } };

  if (now - probe.at <= CANARY_DEADLINE_MS) {
    return { canary: next, reading: { status: "ok" } };
  }

  return {
    canary: { ...next, probe: { ...next.probe, broken: true } },
    ...(probe.broken === true && probe.stage === stage
      ? undefined
      : {
          log: {
            action: "canary_broken" as const,
            name: canary.name,
            reason: stage,
          },
        }),
    reading: {
      evidence: canaryEvidence[stage],
      severity: "warn",
      status: "firing",
    },
  };
};

export const canaryProbeDue = (
  canary: CanaryValue,
  desk: DeskValue,
  health: MailboxHealthValue | undefined,
  now: number
) =>
  canary.probe === undefined &&
  desk.registered !== undefined &&
  desk.asleep === true &&
  health !== undefined &&
  health.retired !== true &&
  !leaseLive(health, now) &&
  (health.oldestWakeSinceAck ?? null) === null &&
  (canary.lastOk === undefined || now - canary.lastOk >= CANARY_INTERVAL_MS);

const idleCanaryReading = (
  canary: CanaryValue,
  desk: DeskValue,
  now: number
): AlarmReadingValue =>
  desk.registered === undefined &&
  now - (canary.lastOk ?? canary.since) >
    CANARY_INTERVAL_MS + CANARY_RESLEEP_GRACE_MS
    ? {
        evidence:
          "Wake canary has not been put back to sleep under a registration: check Muster sleep and ratking desk-wake sleep",
        severity: "warn",
        status: "firing",
      }
    : { status: "ok" };

const observeCanary = Effect.fn("Alarm.observeCanary")(function* observeCanary<
  R,
>(
  canary: CanaryValue,
  desk: DeskValue,
  health: MailboxHealthValue | undefined,
  now: number,
  ports: DeskWakePorts<R>
) {
  if (canary.probe !== undefined) {
    return advanceProbe(canary, canary.probe, desk, health, now);
  }

  if (ports.probe === undefined || !canaryProbeDue(canary, desk, health, now)) {
    return { canary, reading: idleCanaryReading(canary, desk, now) };
  }

  const text = `Wake canary probe at ${DateTime.formatIso(DateTime.makeUnsafe(now))}. Read and acknowledge it; no reply is needed.`;

  const mailed = yield* ports.probe(canary.name, text).pipe(
    Effect.matchEffect({
      onFailure: (failure) =>
        logDeskWake("canary_failed", canary.name, failure.reason).pipe(
          Effect.as(false)
        ),
      onSuccess: () => Effect.succeed(true),
    })
  );

  return mailed
    ? {
        canary: { ...canary, probe: { at: now, stage: "mailed" as const } },
        log: { action: "canary_mailed" as const, name: canary.name },
        reading: { status: "ok" as const },
      }
    : {
        canary,
        reading: {
          evidence: "Wake canary probe mail could not be sent",
          status: "unknown" as const,
        },
      };
});

const sendRequests = Effect.fn("Alarm.sendDeskWakeRequests")(
  function* sendRequests<R>(
    inspection: Inspection,
    state: State,
    now: number,
    ports: DeskWakePorts<R>,
    save: (state: State) => Effect.Effect<void, FleetError, R>
  ) {
    const pending = new Map(Object.entries(state.pending));
    const sent = new Set(state.sent);
    const { desks, waiting } = inspection;

    const prepared = yield* Effect.forEach(
      inspection.requests,
      ([id, request]) =>
        Effect.gen(function* prepare() {
          yield* logDeskWake("wanted", request.name);

          desks.set(request.name, {
            ...desks.get(request.name),
            lastWanted: now,
          });

          const existing = pending.get(id);

          const delivery =
            existing === undefined
              ? yield* ports.prepare(request.waker, request.record).pipe(
                  Effect.tapError((failure) =>
                    logDeskWake("prepare_failed", request.name, failure.reason)
                  ),
                  Effect.option
                )
              : Option.some(existing);

          return { delivery, id, name: request.name };
        }),
      { concurrency: "unbounded" }
    );

    const attempts = prepared.flatMap(({ delivery, id, name }) =>
      Option.isSome(delivery) ? [{ delivery: delivery.value, id, name }] : []
    );

    for (const { delivery, id, name } of attempts) {
      pending.set(id, delivery);

      const wait = waiting.get(name) ?? { attempts: 0, since: now };

      waiting.set(name, { ...wait, attempts: wait.attempts + 1 });
    }

    if (attempts.length > 0) {
      yield* save({
        ...state,
        desks: Object.fromEntries(desks),
        pending: Object.fromEntries(pending),
        waiting: Object.fromEntries(waiting),
      });
    }

    const outcomes = yield* Effect.forEach(
      attempts,
      ({ delivery, id, name }) =>
        ports.send(delivery).pipe(
          Effect.matchEffect({
            onFailure: (failure) =>
              logDeskWake("send_failed", name, failure.reason).pipe(
                Effect.as(false)
              ),
            onSuccess: () => logDeskWake("sent", name).pipe(Effect.as(true)),
          }),
          Effect.map((ok) => ({ id, name, ok }))
        ),
      { concurrency: "unbounded" }
    );

    for (const { id, name, ok } of outcomes) {
      if (ok) {
        sent.add(id);
        pending.delete(id);
        desks.set(name, { ...desks.get(name), lastSent: now });
      }
    }

    return { pending, sent };
  }
);

const forgetIdle = (
  desks: Map<string, DeskValue>,
  watched: ReadonlySet<string>,
  now: number
) =>
  Object.fromEntries(
    [...desks].filter(
      ([name, desk]) =>
        watched.has(name) ||
        now -
          Math.max(
            desk.read?.at ?? 0,
            desk.lastSent ?? 0,
            desk.lastWanted ?? 0
          ) <=
          DESK_MEMORY_MS
    )
  );

export const collectDeskWake = Effect.fn("Alarm.collectDeskWake")(
  function* collectDeskWake<R>(
    configured: Configured,
    sightings: readonly DeskWakeSighting[] | null,
    prior: State | undefined,
    now: number,
    ports: DeskWakePorts<R>,
    save: (state: State) => Effect.Effect<void, FleetError, R>
  ) {
    const state = prior ?? emptyDeskWake;
    const inspection = inspectDesks(configured, sightings, state, now);

    yield* writeLogs(inspection.logs);

    const { pending, sent } = yield* sendRequests(
      inspection,
      state,
      now,
      ports,
      save
    );

    const { desks, readings, waiting } = inspection;

    const watched = new Set(readNames(configured, state));

    for (const [name, wait] of waiting) {
      if (watched.has(name)) {
        readings[`mail.wake/${name}`] ??= readingOf(wait, now);
      }
    }

    let { canary } = state;

    if (canary !== undefined) {
      const observed = yield* observeCanary(
        canary,
        desks.get(canary.name) ?? {},
        inspection.health.get(canary.name),
        now,
        ports
      );

      ({ canary } = observed);

      if ("log" in observed && observed.log !== undefined) {
        yield* writeLogs([observed.log]);
      }

      const key = `mail.wake/${canary.name}`;

      if (observed.reading.status !== "ok" || readings[key] === undefined) {
        readings[key] = observed.reading;
      }
    }

    const { clear: _clear, ...rest } = state;

    return withCanary(
      {
        ...rest,
        desks: forgetIdle(desks, watched, now),
        pending: Object.fromEntries(pending),
        readings,
        sent: [...sent],
        waiting: Object.fromEntries(waiting),
      },
      canary
    );
  }
);

export const deskWakeStatus = (
  state: State | undefined,
  configured: Configured,
  now: number
): DeskWakeStatusValue => {
  const current = state ?? emptyDeskWake;
  const listed = new Set(wakeNames(configured, current));
  const names = new Set([...listed, ...Object.keys(current.desks ?? {})]);

  return {
    desks: Object.fromEntries(
      [...names].toSorted().map((name) => {
        const desk = current.desks?.[name] ?? {};

        return [
          name,
          {
            asleep: desk.asleep === true,
            ...(current.canary?.name === name
              ? { canary: true as const }
              : undefined),
            healthReadable:
              desk.read?.ok === true && now - desk.read.at <= READ_FRESH_MS,
            lastSent: desk.lastSent ?? null,
            lastWanted: desk.lastWanted ?? null,
            listed: listed.has(name),
          },
        ];
      })
    ),
    generatedAt: now,
    version: 1,
  };
};
