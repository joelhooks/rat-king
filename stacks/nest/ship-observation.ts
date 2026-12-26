import { Schema } from "effect";

import { restartCauseValues } from "../../packages/alchemy-nest/src/systemd.ts";
import type {
  RestartEvent,
  RestartObservation,
  ShipReceipt,
} from "./ship-config.ts";

const Micros = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ProcessStart = Schema.Struct({
  active: Schema.Boolean,
  enteredMicros: Micros,
  exitedMicros: Micros,
  pid: Micros,
});

export const observeRestart = (
  before: typeof ProcessStart.Type | null,
  after: typeof ProcessStart.Type | null
): typeof RestartObservation.Type => {
  if (
    before === null ||
    after === null ||
    !after.active ||
    after.pid === 0 ||
    after.enteredMicros === 0
  ) {
    return { durationSeconds: null, restarted: null };
  }

  const restarted =
    before.enteredMicros !== after.enteredMicros || before.pid !== after.pid;

  if (!restarted) {
    return { durationSeconds: 0, restarted };
  }

  const durationSeconds =
    after.exitedMicros > 0 && after.enteredMicros >= after.exitedMicros
      ? (after.enteredMicros - after.exitedMicros) / 1_000_000
      : null;

  return { durationSeconds, restarted };
};

export const observedRestartEvent = (
  events: readonly (typeof RestartEvent.Type)[],
  before: typeof ProcessStart.Type | null,
  after: typeof ProcessStart.Type | null
): typeof RestartEvent.Type => {
  const last = events.at(-1);

  const event = {
    durationSeconds: 0,
    observation: observeRestart(before, after),
    phase:
      last?.phase === "deferred"
        ? ("deferred" as const)
        : ("completed" as const),
    restarted: null,
  };

  return last?.retryAt === undefined
    ? event
    : { ...event, retryAt: last.retryAt };
};

export const restartOutcome = (
  events: readonly (typeof RestartEvent.Type)[]
): Pick<typeof ShipReceipt.Type, "celldRestarted" | "restartSeconds"> => {
  const observed = events.findLast(
    (event) => event.observation !== undefined
  )?.observation;

  if (observed !== undefined) {
    return {
      celldRestarted: observed.restarted,
      restartSeconds: observed.durationSeconds,
    };
  }

  const last = events.at(-1);
  const restarted = events.some((event) => event.restarted === true);
  const uncertain = last === undefined || last.restarted === null;

  return {
    celldRestarted: restarted || !uncertain ? restarted : null,
    restartSeconds: uncertain
      ? null
      : events.reduce((duration, event) => duration + event.durationSeconds, 0),
  };
};

const knownRestartUnits: ReadonlySet<string> = new Set([
  "rat-king-celld.service",
  "rat-king-seaweedfs.service",
  "rat-king-storage-retention.service",
  "rat-king-storage-grow.service",
  "rat-king-mailbox-backup.service",
  "rat-king-claude-sidecar.service",
  "rat-king.slice",
]);

const knownCauses: ReadonlySet<string> = new Set(restartCauseValues);

const restartLabel = (unit: string, cause: string) => {
  const causes = [
    ...new Set(
      cause
        .split(", ")
        .map((part) => (knownCauses.has(part) ? part : "other cause"))
    ),
  ].join(", ");

  return `${knownRestartUnits.has(unit) ? unit : "other unit"}: ${causes}`;
};

interface Attributed {
  readonly cause: string;
  readonly unit: string;
}

const attributed = (
  events: readonly (typeof RestartEvent.Type)[],
  keep: (event: typeof RestartEvent.Type) => boolean
): Attributed[] =>
  events.flatMap((event) =>
    keep(event) && event.cause !== undefined && event.unit !== undefined
      ? [{ cause: event.cause, unit: event.unit }]
      : []
  );

const rawKey = ({ cause, unit }: Attributed) => JSON.stringify([unit, cause]);

const tally = (restarts: readonly Attributed[]) => {
  const counts = new Map<string, number>();

  for (const restart of restarts) {
    counts.set(rawKey(restart), (counts.get(rawKey(restart)) ?? 0) + 1);
  }

  return counts;
};

const unmatched = (
  requests: readonly Attributed[],
  observed: readonly Attributed[]
) => {
  const asked = tally(requests);
  const seen = tally(observed);

  return requests.filter(
    (request) =>
      (asked.get(rawKey(request)) ?? 0) > (seen.get(rawKey(request)) ?? 0)
  );
};

const display = (restarts: readonly Attributed[]) => [
  ...new Set(restarts.map(({ cause, unit }) => restartLabel(unit, cause))),
];

const restartReason = (
  restarted: boolean | null,
  events: readonly (typeof RestartEvent.Type)[]
) => {
  if (restarted === null) {
    return null;
  }

  const observed = attributed(
    events,
    (event) => event.phase === "completed" && event.restarted === true
  );

  const pending = display(
    unmatched(
      attributed(events, (event) => event.phase === "requested"),
      observed
    )
  );

  const tail =
    pending.length === 0
      ? ""
      : `; requested, not observed: ${pending.join("; ")}`;

  if (!restarted) {
    return `celld unchanged; not restarted${tail}`;
  }

  const named =
    observed.length === 0 ? "cause not recorded" : display(observed).join("; ");

  return `celld restarted; ${named}${tail}`;
};

export const deployOutcome = (
  code: number,
  events: readonly (typeof RestartEvent.Type)[]
): Pick<
  typeof ShipReceipt.Type,
  "celldRestarted" | "restartReason" | "restartSeconds" | "retryAt" | "override"
> & { readonly result: "success" | "failed" | "deferred" } => {
  const lastGate = events.at(-1);
  const deferral = events.findLast((event) => event.phase === "deferred");
  let result: "success" | "failed" | "deferred" = "failed";

  if (code === 0) {
    result = "success";
  } else if (deferral !== undefined) {
    result = "deferred";
  }

  const overrides = new Set(
    events.flatMap(({ override }) => (override === undefined ? [] : [override]))
  );

  const restarts = restartOutcome(events);
  const reason = restartReason(restarts.celldRestarted, events);

  const outcome =
    reason === null ? restarts : { ...restarts, restartReason: reason };

  const verdict =
    overrides.size === 0
      ? { ...outcome, result }
      : { ...outcome, override: [...overrides].join("; "), result };

  const retryAt = result === "deferred" ? deferral?.retryAt : lastGate?.retryAt;

  return retryAt === undefined ? verdict : { ...verdict, retryAt };
};
