import { Clock, Console, Effect, Option, Random } from "effect";

import type { DeskWakeSighting } from "./alarm-desk-wake.ts";
import { isNamedReader } from "./alarm-held-mail.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import type { NameLookup } from "./alarm-name-lookup.ts";
import { needsTurnHealth } from "./alarm-stranded.ts";
import { livingTargets, mergeWakeTargets } from "./alarm-wakes.ts";
import type { MailCheck, WakeSighting, WakeTarget } from "./alarm-wakes.ts";
import type { StageConfigValue } from "./stage-config.ts";

interface CheckProgress {
  expected: readonly (typeof WakeTarget.Type)[];
  total: number;
  unlisted: number;
}

const observeWakes = Effect.fn("Alarm.observeWakes")(function* observeWakes(
  config: StageConfigValue,
  readers: readonly (typeof WakeTarget.Type)[] | undefined,
  previous: readonly (typeof WakeTarget.Type)[],
  finished: (typeof WakeSighting.Type)[],
  progress: CheckProgress,
  lookup: NameLookup | undefined
) {
  const configured = config.alarm?.wakeTargets ?? [];

  if (
    readers === undefined &&
    previous.length === 0 &&
    configured.length === 0
  ) {
    return null;
  }

  const known =
    config.alarm?.readersLeasedOnly === true
      ? livingTargets(previous, readers ?? [], configured)
      : [...previous, ...(readers ?? [])];

  const unique = mergeWakeTargets(known, configured) ?? [];

  if (unique.length === 0) {
    return [];
  }

  progress.total = unique.length;

  const prepared = yield* prepareAlarmMail(
    config,
    unique.map((reader) => reader.name),
    "",
    true,
    undefined,
    undefined,
    lookup === undefined
      ? undefined
      : {
          lookup,
          names: unique
            .filter((reader) => reader.alive === true && isNamedReader(reader))
            .map(({ name }) => name),
        }
  );

  const listed = new Set(prepared.targets.map((target) => target.name));

  progress.unlisted = unique.filter(({ name }) => !listed.has(name)).length;

  const now = yield* Clock.currentTimeMillis;

  const expected = unique.filter((reader) => reader.configured === true);

  progress.expected = expected;

  const others = yield* Random.shuffle(
    unique.filter((reader) => reader.configured !== true)
  );

  yield* Effect.forEach(
    [
      ...expected,
      ...others.filter(({ name }) => !listed.has(name)),
      ...others.filter(({ name }) => listed.has(name)),
    ],
    (reader) =>
      Effect.gen(function* observe() {
        const target = prepared.targets.find(
          (item) => item.name === reader.name
        );

        const health =
          target === undefined
            ? null
            : yield* prepared.client
                .health(target.did, target.name)
                .pipe(Effect.orElseSucceed(() => null));

        const retirement = health?.retired ?? null;

        const turn =
          health?.lastTurnStartedAt !== undefined ||
          config.alarm?.notify.sender !== undefined ||
          target === undefined ||
          health?.lease === null ||
          health === null ||
          !needsTurnHealth({ ...reader, health, retired: retirement }, now)
            ? null
            : yield* prepared.client
                .turnHealth(target.did, target.name, health.lease.holder, true)
                .pipe(Effect.orElseSucceed(() => null));

        const lastTurn =
          health?.lastTurnStartedAt ??
          (turn === null ? undefined : Date.parse(turn.at));

        const defaultUnackedMinutes = config.alarm?.wakeUnackedMinutes;

        finished.push({
          ...reader,
          health,
          retired: retirement,
          ...(target === undefined
            ? { unlisted: true as const }
            : { did: target.did }),
          ...(lastTurn === undefined ? undefined : { lastTurnAt: lastTurn }),
          ...(defaultUnackedMinutes === undefined
            ? undefined
            : { defaultUnackedMinutes }),
        });
      }),
    { concurrency: 4, discard: true }
  );

  return finished;
}, Effect.scoped);

export const checkWakeHealth = Effect.fn("Alarm.checkWakeHealth")(
  function* checkWakeHealth(
    config: StageConfigValue,
    readers?: readonly (typeof WakeTarget.Type)[],
    previous: readonly (typeof WakeTarget.Type)[] = [],
    lookup?: NameLookup
  ) {
    const finished: (typeof WakeSighting.Type)[] = [];
    const progress: CheckProgress = { expected: [], total: 0, unlisted: 0 };

    const complete = yield* observeWakes(
      config,
      readers,
      previous,
      finished,
      progress,
      lookup
    ).pipe(Effect.timeoutOption("15 seconds"));

    if (Option.isSome(complete)) {
      return {
        unlisted: progress.unlisted,
        wakes: complete.value,
      } satisfies MailCheck;
    }

    const answered = finished.filter((item) => item.health !== null);

    const cut = { answered: answered.length, total: progress.total };

    yield* Console.error(
      JSON.stringify({ alarm: "mail-health-partial", ...cut })
    );

    const unread: readonly (typeof WakeSighting.Type)[] = progress.expected
      .filter(({ name }) => !answered.some((item) => item.name === name))
      .map((target) => ({ ...target, health: null, retired: null }));

    const unlisted = finished.filter(
      (item) =>
        item.unlisted === true &&
        item.alive === true &&
        item.configured !== true
    );

    return {
      cut,
      wakes:
        answered.length === 0 ? null : [...answered, ...unread, ...unlisted],
    } satisfies MailCheck;
  },
  Effect.orElseSucceed((): MailCheck => ({ failed: true, wakes: null }))
);

export const collectDeskWakeHealth = Effect.fn("Alarm.collectDeskWakeHealth")(
  function* collectDeskWakeHealth(
    config: StageConfigValue,
    names: readonly string[],
    cycle?: number
  ) {
    const desks = new Set(names);

    if (desks.size === 0) {
      return [];
    }

    const unanswered = new Set<string>();

    const { client, targets } = yield* prepareAlarmMail(
      config,
      [...desks],
      "",
      true,
      "desk-wake",
      { cycle: cycle ?? 0, unanswered }
    );

    return yield* Effect.forEach(
      desks,
      (name) => {
        const target = targets.find((candidate) => candidate.name === name);

        return target === undefined
          ? Effect.succeed<DeskWakeSighting>({
              health: null,
              name,
              unavailable: unanswered.has(name) ? "lookup" : "directory",
            })
          : client.health(target.did, name).pipe(
              Effect.timeout("8 seconds"),
              Effect.orElseSucceed(() => null),
              Effect.map((health) => ({ health, name }))
            );
      },
      { concurrency: 4 }
    );
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.timeout("20 seconds"),
      Effect.orElseSucceed(() => null)
    )
);
