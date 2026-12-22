import { Clock, Console, Effect, Option, Random } from "effect";

import type { DeskWakeSighting } from "./alarm-desk-wake.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import { needsTurnHealth } from "./alarm-stranded.ts";
import { mergeWakeTargets } from "./alarm-wakes.ts";
import type { WakeSighting, WakeTarget } from "./alarm-wakes.ts";
import type { StageConfigValue } from "./stage-config.ts";

const observeWakes = Effect.fn("Alarm.observeWakes")(function* observeWakes(
  config: StageConfigValue,
  readers: readonly (typeof WakeTarget.Type)[] | undefined,
  previous: readonly (typeof WakeTarget.Type)[],
  finished: (typeof WakeSighting.Type)[],
  progress: { total: number; unlisted: number }
) {
  const configured = config.alarm?.wakeTargets ?? [];

  if (
    readers === undefined &&
    previous.length === 0 &&
    configured.length === 0
  ) {
    return null;
  }

  const unique =
    mergeWakeTargets([...previous, ...(readers ?? [])], configured) ?? [];

  if (unique.length === 0) {
    return [];
  }

  progress.total = unique.length;

  const prepared = yield* prepareAlarmMail(
    config,
    unique.map((reader) => reader.name),
    "",
    true
  );

  const listed = new Set(prepared.targets.map((target) => target.name));

  progress.unlisted = unique.filter(({ name }) => !listed.has(name)).length;

  const now = yield* Clock.currentTimeMillis;

  const expected = unique.filter((reader) => reader.configured === true);

  const others = yield* Random.shuffle(
    unique.filter((reader) => reader.configured !== true)
  );

  yield* Effect.forEach(
    [...expected, ...others],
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

export interface MailCheck {
  readonly cut?: { readonly answered: number; readonly total: number };
  readonly failed?: true;
  readonly unlisted?: number;
  readonly wakes: readonly (typeof WakeSighting.Type)[] | null;
}

export const checkWakeHealth = Effect.fn("Alarm.checkWakeHealth")(
  function* checkWakeHealth(
    config: StageConfigValue,
    readers?: readonly (typeof WakeTarget.Type)[],
    previous: readonly (typeof WakeTarget.Type)[] = []
  ) {
    const finished: (typeof WakeSighting.Type)[] = [];
    const progress = { total: 0, unlisted: 0 };

    const complete = yield* observeWakes(
      config,
      readers,
      previous,
      finished,
      progress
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

    return {
      cut,
      wakes: answered.length === 0 ? null : answered,
    } satisfies MailCheck;
  },
  Effect.orElseSucceed((): MailCheck => ({ failed: true, wakes: null }))
);

export const collectWakeHealth = (
  ...args: Parameters<typeof checkWakeHealth>
) => checkWakeHealth(...args).pipe(Effect.map(({ wakes }) => wakes));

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
