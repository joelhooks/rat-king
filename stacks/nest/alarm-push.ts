import { Clock, Console, Effect, Option } from "effect";

import { SecretStore } from "../../apps/mailbox/cli/secrets.ts";
import { cryptoOperation } from "../../packages/envelope/src/webcrypto.ts";
import type { NoticeValue } from "../../packages/lexicon/src/device.pendingPush.ts";
import { base64url } from "../../packages/mailbox-client/src/auth.ts";
import { apnsSender } from "./alarm-apns.ts";
import type { PushOutcome, SendPush } from "./alarm-apns.ts";
import type { AlarmSettingsValue } from "./alarm-config.ts";
import { prepareAlarmMail } from "./alarm-mail.ts";
import type {
  PushAttemptValue,
  PushAttemptsValue,
  TokenHealthValue,
} from "./alarm-push-state.ts";
import type { StageConfigValue } from "./stage-config.ts";

interface PushSighting {
  readonly name: string;
  readonly notice: NoticeValue | undefined;
}

interface FactDetail {
  readonly apnsId?: string | undefined;
  readonly environment?: string;
  readonly failures?: number;
  readonly reason?: string | undefined;
  readonly status?: number | undefined;
  readonly transport?: string | undefined;
}

interface ReadyPush {
  readonly digest: string;
  readonly name: string;
  readonly notice: NoticeValue;
}

const fact = (action: string, name?: string, detail: FactDetail = {}) =>
  Console.log(JSON.stringify({ action, name, ...detail }));

export const BAD_TOKEN_LIMIT = 3;

const DEAD_AT_ONCE = new Set(["ExpiredToken", "Unregistered"]);

const digestOf = (token: string) =>
  cryptoOperation(
    crypto.subtle.digest.bind(
      crypto.subtle,
      "SHA-256",
      new TextEncoder().encode(token)
    )
  ).pipe(Effect.map((bytes) => base64url(new Uint8Array(bytes))));

const sight = ({ name, notice }: PushSighting) =>
  notice === undefined
    ? Effect.succeed([])
    : digestOf(notice.token).pipe(
        Effect.map((digest): ReadyPush[] => [{ digest, name, notice }]),
        Effect.orElseSucceed(() => [])
      );

export const judgeToken = (
  prior: TokenHealthValue | undefined,
  digest: string,
  outcome: PushOutcome
): TokenHealthValue | undefined => {
  if (outcome.sent) {
    return undefined;
  }

  const same = prior?.digest === digest ? prior : undefined;
  const reason = outcome.cause.reason ?? "";
  const dead = outcome.cause.status === 410 && DEAD_AT_ONCE.has(reason);

  if (!dead && reason !== "BadDeviceToken") {
    return same;
  }

  const failures = (same?.failures ?? 0) + 1;

  return {
    digest,
    failures,
    reason,
    stale: dead || failures >= BAD_TOKEN_LIMIT,
  };
};

export const loadAlarmPush = Effect.fn("Alarm.loadPush")(
  function* loadAlarmPush(config: AlarmSettingsValue["push"]) {
    if (config === undefined) {
      return null;
    }

    const secrets = yield* SecretStore;
    const leased = yield* secrets.lease(config.secret).pipe(Effect.option);

    const send = Option.isSome(leased) ? yield* apnsSender(leased.value) : null;

    if (send === null) {
      yield* fact("push.unconfigured");
    }

    return send;
  }
);

export const collectPush = Effect.fn("Alarm.collectPush")(
  function* collectPush(config: StageConfigValue, names: readonly string[]) {
    const { client, targets } = yield* prepareAlarmMail(
      config,
      names,
      "",
      true
    );

    return yield* Effect.forEach(
      names,
      (name) => {
        const target = targets.find((candidate) => candidate.name === name);

        return target === undefined
          ? Effect.succeed({ name, notice: undefined })
          : client.pendingPush(target.did).pipe(
              Effect.map(({ notice }) => ({ name, notice })),
              Effect.orElseSucceed(() => ({ name, notice: undefined }))
            );
      },
      { concurrency: 4 }
    );
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.timeout("8 seconds"),
      Effect.orElseSucceed(() => [])
    )
);

const parked = (last: PushAttemptValue | undefined, digest: string) =>
  last?.token?.stale === true && last.token.digest === digest;

const throttled = (
  last: PushAttemptValue | undefined,
  notice: NoticeValue,
  now: number
) =>
  last !== undefined &&
  (notice.messageId === last.messageId ||
    notice.admissionSeq <= last.admissionSeq ||
    now - last.at < 60_000);

const pick = (
  next: Map<string, PushAttemptValue>,
  candidates: readonly ReadyPush[],
  now: number
) => {
  const ready: ReadyPush[] = [];

  for (const candidate of candidates) {
    const { digest, name, notice } = candidate;
    const last = next.get(name);

    if (parked(last, digest) || throttled(last, notice, now)) {
      continue;
    }

    const attempt: PushAttemptValue = {
      admissionSeq: notice.admissionSeq,
      at: now,
      messageId: notice.messageId,
    };

    next.set(
      name,
      last?.token === undefined ? attempt : { ...attempt, token: last.token }
    );
    ready.push(candidate);
  }

  return ready;
};

const record = (
  next: Map<string, PushAttemptValue>,
  { digest, name }: ReadyPush,
  outcome: PushOutcome
) => {
  const attempt = next.get(name);

  if (attempt === undefined) {
    return { changed: false, stale: undefined };
  }

  const { token: before, ...rest } = attempt;
  const after = judgeToken(before, digest, outcome);

  if (JSON.stringify(before) === JSON.stringify(after)) {
    return { changed: false, stale: undefined };
  }

  next.set(name, after === undefined ? rest : { ...rest, token: after });

  const fresh =
    after?.stale === true &&
    (before?.stale !== true || before.digest !== after.digest);

  return { changed: true, stale: fresh ? after : undefined };
};

const report = (name: string, outcome: PushOutcome) =>
  outcome.sent
    ? fact("push.sent", name, { apnsId: outcome.apnsId })
    : fact("push.failed", name, outcome.cause);

export const dispatchPush = Effect.fn("Alarm.dispatchPush")(
  function* dispatchPush<E, R>(
    prior: PushAttemptsValue,
    seen: readonly PushSighting[],
    send: SendPush,
    save: (attempts: PushAttemptsValue) => Effect.Effect<void, E, R>
  ) {
    const now = yield* Clock.currentTimeMillis;
    const next = new Map(Object.entries(prior));
    const candidates = yield* Effect.forEach(seen, sight, { concurrency: 4 });
    const ready = pick(next, candidates.flat(), now);

    if (ready.length === 0) {
      return;
    }

    yield* save(Object.fromEntries(next));

    const outcomes = yield* Effect.forEach(
      ready,
      (push) =>
        send(push.notice).pipe(
          Effect.tap((outcome) => report(push.name, outcome)),
          Effect.map((outcome) => ({ outcome, push }))
        ),
      { concurrency: 4 }
    );

    let changed = false;
    const parkedNow: { push: ReadyPush; stale: TokenHealthValue }[] = [];

    for (const { outcome, push } of outcomes) {
      const change = record(next, push, outcome);

      changed ||= change.changed;

      if (change.stale !== undefined) {
        parkedNow.push({ push, stale: change.stale });
      }
    }

    if (changed) {
      yield* save(Object.fromEntries(next));
    }

    yield* Effect.forEach(
      parkedNow,
      ({ push, stale }) =>
        fact("push.stale", push.name, {
          environment: push.notice.environment,
          failures: stale.failures,
          reason: stale.reason,
        }),
      { discard: true }
    );
  }
);
