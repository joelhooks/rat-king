import { connect } from "node:net";

import { DateTime, Effect, Schema } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";

const Port = Schema.Int.check(
  Schema.isBetween({ maximum: 65_535, minimum: 1 })
);

const Ipv4 = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u
  )
);

export const UplinkTarget = Schema.Struct({ host: Ipv4, port: Port });

export const UplinkHoldSettings = Schema.Struct({
  gatewayPort: Schema.optionalKey(Port),
  minutes: Schema.Int.check(Schema.isBetween({ maximum: 60, minimum: 1 })),
  targets: Schema.Array(UplinkTarget).check(Schema.isMinLength(2)),
});

export type UplinkHoldSettingsValue = typeof UplinkHoldSettings.Type;

export const UplinkVerdict = Schema.Literals(["up", "lan-only", "unknown"]);

export const UplinkFact = Schema.Struct({
  evidence: Schema.String,
  holdMs: Schema.Finite,
  verdict: UplinkVerdict,
});

export type UplinkFactValue = typeof UplinkFact.Type;

export const UPLINK_HELD_KEYS = [
  "digest.fail",
  "backup.restore-drill",
] as const;

const HeldKey = Schema.Literals(UPLINK_HELD_KEYS);

const HeldItem = Schema.Struct({ evidence: Schema.String, key: HeldKey });

export const UplinkLoss = Schema.Struct({
  expired: Schema.Boolean,
  held: Schema.Array(HeldItem),
  last: Schema.Finite,
  since: Schema.Finite,
});

export type UplinkLossValue = typeof UplinkLoss.Type;

export interface UplinkEpisode {
  readonly end: number;
  readonly held: readonly (typeof HeldItem.Type)[];
  readonly since: number;
}

export const DEFAULT_GATEWAY_PORT = 53;

export const UPLINK_CONNECT_MS = 2000;

const routeOf = (line: string) => {
  const fields = line.trim().split(/\s+/u);

  const gateway = fields[2] ?? "";

  const flags = Number.parseInt(fields[3] ?? "", 16);

  if (
    fields[1] !== "00000000" ||
    fields[7] !== "00000000" ||
    !/^[0-9A-Fa-f]{8}$/u.test(gateway) ||
    gateway === "00000000" ||
    Number.isNaN(flags) ||
    flags % 4 !== 3
  ) {
    return [];
  }

  const octets = [6, 4, 2, 0].map((at) =>
    Number.parseInt(gateway.slice(at, at + 2), 16)
  );

  return [{ address: octets.join("."), metric: Number(fields[6] ?? 0) }];
};

export const defaultGateway = (table: string) => {
  const routes = table
    .split("\n")
    .slice(1)
    .flatMap(routeOf)
    .toSorted((a, b) => (a.metric || 0) - (b.metric || 0));

  return routes[0]?.address ?? null;
};

export const uplinkVerdict = (
  gateway: boolean | null,
  internet: readonly boolean[]
): typeof UplinkVerdict.Type => {
  if (gateway !== true || internet.length === 0) {
    return "unknown";
  }

  return internet.some(Boolean) ? "up" : "lan-only";
};

export const answers = (host: string, port: number, timeoutMs: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = connect({ host, port });

    const finish = (answered: boolean) => {
      socket.destroy();
      resume(Effect.succeed(answered));
    };

    socket.once("connect", () => {
      finish(true);
    });

    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED");
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.succeed(false),
    })
  );

export const probeUplink = <E, R>(
  settings: UplinkHoldSettingsValue,
  routeTable: Effect.Effect<string, E, R>,
  timeoutMs = UPLINK_CONNECT_MS
): Effect.Effect<UplinkFactValue, never, R> => {
  const holdMs = settings.minutes * 60_000;

  const unknown = (evidence: string): UplinkFactValue => ({
    evidence,
    holdMs,
    verdict: "unknown",
  });

  return Effect.gen(function* probe() {
    const gateway = defaultGateway(yield* routeTable);

    if (gateway === null) {
      return unknown("no IPv4 default gateway in the route table");
    }

    const [lan, internet] = yield* Effect.all(
      [
        answers(
          gateway,
          settings.gatewayPort ?? DEFAULT_GATEWAY_PORT,
          timeoutMs
        ),
        Effect.forEach(
          settings.targets,
          (target) => answers(target.host, target.port, timeoutMs),
          { concurrency: "unbounded" }
        ),
      ],
      { concurrency: "unbounded" }
    );

    const verdict = uplinkVerdict(lan, internet);

    const reached = settings.targets
      .filter((_, index) => internet[index] === true)
      .map((target) => target.host);

    return {
      evidence: lan
        ? `gateway answered; internet targets answering: ${reached.length === 0 ? "none" : reached.join(", ")}`
        : "gateway did not answer",
      holdMs,
      verdict,
    };
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs + 1000,
      orElse: () => Effect.succeed(unknown("uplink probe timed out")),
    }),
    Effect.orElseSucceed(() => unknown("route table unreadable"))
  );
};

const stamp = (at: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(at)).slice(11, 16);

type HeldKeyValue = (typeof UPLINK_HELD_KEYS)[number];

export type HoldCandidates = Readonly<Partial<Record<HeldKeyValue, string>>>;

export type HeldReadings = Readonly<
  Partial<Record<HeldKeyValue, AlarmReadingValue>>
>;

export interface UplinkHold {
  readonly ended: UplinkEpisode | undefined;
  readonly loss: UplinkLossValue | undefined;
  readonly readings: HeldReadings;
}

const holdCandidates = (
  candidates: HoldCandidates,
  raised: readonly string[],
  why: string,
  window: string
) => {
  const readings: Partial<Record<HeldKeyValue, AlarmReadingValue>> = {};

  const held: (typeof HeldItem.Type)[] = [];

  for (const key of UPLINK_HELD_KEYS) {
    const evidence = candidates[key];

    if (evidence === undefined || raised.includes(key)) {
      continue;
    }

    held.push({ evidence, key });

    readings[key] = {
      evidence: `${why}; ${evidence}`,
      recipients: [],
      status: "maintenance",
      windows: [window],
    };
  }

  return { held, readings };
};

const liveLoss = (
  prior: UplinkLossValue | undefined,
  fact: UplinkFactValue,
  now: number
) =>
  prior !== undefined && now - prior.last < fact.holdMs ? prior : undefined;

const lanOnlyLoss = (
  prior: UplinkLossValue | undefined,
  now: number
): UplinkLossValue => ({
  expired: prior?.expired ?? false,
  held: prior?.held ?? [],
  last: now,
  since: prior?.since ?? now,
});

export const uplinkHolds = (
  prior: UplinkLossValue | undefined,
  fact: UplinkFactValue | undefined,
  now: number
) => {
  if (fact === undefined || fact.verdict === "unknown") {
    return false;
  }

  const live = liveLoss(prior, fact, now);

  if (fact.verdict === "up") {
    return live !== undefined && !live.expired;
  }

  const loss = lanOnlyLoss(live, now);

  return !loss.expired && now - loss.since < fact.holdMs;
};

const endLoss = (
  live: UplinkLossValue | undefined,
  candidates: HoldCandidates,
  raised: readonly string[]
): UplinkHold => {
  if (live === undefined || live.expired) {
    return { ended: undefined, loss: undefined, readings: {} };
  }

  const graced = holdCandidates(
    candidates,
    raised,
    `held one cycle after the uplink loss since ${stamp(live.since)}Z ended`,
    `uplink:${live.since}`
  );

  const held = live.held.filter((item) => !raised.includes(item.key));

  return {
    ended:
      held.length === 0
        ? undefined
        : { end: live.last, held, since: live.since },
    loss: undefined,
    readings: graced.readings,
  };
};

export const holdUplink = (
  prior: UplinkLossValue | undefined,
  fact: UplinkFactValue | undefined,
  candidates: HoldCandidates,
  raised: readonly string[],
  now: number
): UplinkHold => {
  if (fact === undefined) {
    return { ended: undefined, loss: undefined, readings: {} };
  }

  const live = liveLoss(prior, fact, now);

  if (fact.verdict === "up") {
    return endLoss(live, candidates, raised);
  }

  if (fact.verdict === "unknown") {
    return { ended: undefined, loss: live, readings: {} };
  }

  const loss = lanOnlyLoss(live, now);

  if (!uplinkHolds(prior, fact, now)) {
    return { ended: undefined, loss: { ...loss, expired: true }, readings: {} };
  }

  const hold = holdCandidates(
    candidates,
    raised,
    `held for uplink loss since ${stamp(loss.since)}Z (${fact.evidence})`,
    `uplink:${loss.since}`
  );

  return {
    ended: undefined,
    loss: {
      ...loss,
      held: [
        ...loss.held,
        ...hold.held.filter(
          (item) => !loss.held.some((seen) => seen.key === item.key)
        ),
      ],
    },
    readings: hold.readings,
  };
};

export const uplinkSummaryText = (episode: UplinkEpisode) =>
  `📡 uplink loss ended: the LAN gateway answered but no internet target did from ${DateTime.formatIso(DateTime.makeUnsafe(episode.since))} to ${DateTime.formatIso(DateTime.makeUnsafe(episode.end))} (${Math.max(0, Math.round((episode.end - episode.since) / 1000))} seconds). Held instead of raised: ${episode.held
    .map((item) => `${item.key} (${item.evidence})`)
    .join("; ")}. SR 🐀`;
