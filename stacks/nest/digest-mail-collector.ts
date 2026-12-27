import { Clock, Effect, Option } from "effect";
import { FetchHttpClient } from "effect/http";

import { secretStoreLayer } from "../../apps/mailbox/cli/secrets.ts";
import { collectReaderHeartbeats } from "./alarm-collector.ts";
import { readAlarmJournal } from "./alarm-command.ts";
import { lastMailboxFeed } from "./alarm-letter-collector.ts";
import { feedLines } from "./alarm-letter-readings.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import {
  busyMailLines,
  abandonedMailLines,
  strandedMailLines,
} from "./alarm-stranded.ts";
import { checkWakeHealth } from "./alarm-wake-collector.ts";
import type { MailCheck, WakeSighting } from "./alarm-wakes.ts";
import type { StageConfigValue } from "./stage-config.ts";

export const digestRetirementObservations = Effect.fn(
  "Digest.retirementObservations"
)(function* digestRetirementObservations<E, R>(
  seen: readonly (typeof WakeSighting.Type)[],
  scan: Effect.Effect<readonly string[], E, R>
) {
  if (
    !seen.some(
      (item) => item.health !== null && item.health.retired === undefined
    )
  ) {
    return seen;
  }

  const retired = yield* scan.pipe(Effect.orElseSucceed(() => null));

  return retired === null
    ? seen
    : seen.map((item) => ({
        ...item,
        retired: item.retired ?? retired.includes(item.name),
      }));
});

const mailCheckLines = (
  seen: readonly (typeof WakeSighting.Type)[],
  { cut, failed, unlisted = 0 }: Omit<MailCheck, "wakes">
) => {
  if (failed === true) {
    return ["mail check failed, so waiting mail may be missing here"];
  }

  if (cut !== undefined) {
    return [
      `mail check cut short: read ${cut.answered} of ${cut.total} mailboxes, so waiting mail may be missing here`,
    ];
  }

  const unread = seen.filter((item) => item.health === null).length;

  return unread === 0
    ? []
    : [
        `mail check could not read ${unread} of ${seen.length} mailboxes${unlisted === 0 ? "" : ` (${unlisted} not in the alarm's directory)`}`,
      ];
};

export const digestMailLines = (
  seen: readonly (typeof WakeSighting.Type)[],
  check: Omit<MailCheck, "wakes">,
  readersKnown: boolean,
  now: number
) => [
  ...mailCheckLines(seen, check),
  ...strandedMailLines(seen, now),
  ...busyMailLines(seen, now),
  ...(readersKnown ? abandonedMailLines(seen, now) : []),
];

export const collectDigestWaitingMail = Effect.fn(
  "Nest.collectDigestWaitingMail"
)(
  function* collectDigestWaitingMail(config: StageConfigValue) {
    const readers = yield* Effect.forEach(
      config.alarm?.readerHeartbeats ?? [],
      (source) => collectReaderHeartbeats(source).pipe(Effect.option),
      { concurrency: "unbounded" }
    );

    const previous = yield* readAlarmJournal(
      config.runtime.RAT_KING_STATE_DIR
    ).pipe(Effect.orElseSucceed(() => null));

    const { wakes, ...check } = yield* checkWakeHealth(
      config,
      readers.flatMap((reader) =>
        Option.isSome(reader) ? reader.value.targets : []
      ),
      previous?.sources.wakeTargets
    );

    const observations = yield* digestRetirementObservations(
      wakes ?? [],
      prepareAlarmMail(config, [], "", true).pipe(
        Effect.flatMap((prepared) => prepared.client.retirements()),
        Effect.scoped
      )
    );

    const now = yield* Clock.currentTimeMillis;

    const { mailboxFeed } = yield* lastMailboxFeed(config);

    return [
      ...digestMailLines(
        observations,
        check,
        readers.length > 0 && readers.every(Option.isSome),
        now
      ),
      ...(mailboxFeed === undefined ? [] : feedLines(mailboxFeed, now)),
    ];
  },
  (effect) =>
    effect.pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
);
