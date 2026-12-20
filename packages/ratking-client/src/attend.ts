import type * as Prefs from "@rat-king/lexicon/attention.prefs";
import type * as Status from "@rat-king/lexicon/attention.status";
import { Data, Match, Option } from "effect";

import type { KindValue } from "../../mailbox-client/src/payload.ts";
import { nameFor } from "./name.ts";
import type { ReservedValue } from "./name.ts";

export const senderName = (input: {
  readonly template: string;
  readonly reserved: ReservedValue;
  readonly known: Option.Option<string>;
  readonly claimed: string;
  readonly did: string;
  readonly verified: boolean;
}): string =>
  input.known.pipe(
    Option.orElse(() => nameFor(input.template, input.reserved, input.did)),
    Option.orElse(() =>
      input.verified ? Option.some(input.claimed) : Option.none()
    ),
    Option.getOrElse(() => input.did)
  );

export interface Arrival {
  readonly routedCopy?: boolean;
  readonly routedWake?: boolean;
  readonly delegatedTo?: string;
  readonly copy?: boolean;
  readonly wakeStatus?: "matched" | "timedOut" | "targetGone" | "failed";
  readonly digestMinutes?: number;
  readonly from?: string;
  readonly group?: string;
  readonly kind: KindValue;
  readonly quiet?: boolean;
  readonly sender?: string;
  readonly sentBy?: string;
  readonly thread?: string;
  readonly type?: string;
  readonly verified?: boolean;
  readonly relay?: unknown;
}

export interface Levers {
  readonly enabled?: boolean;
  readonly owner?: string;
  readonly prefs?: Prefs.MainValue;
  readonly status?: Status.MainValue;
}

export type TurnFold = Readonly<Record<string, never>>;

export type Fact =
  | "to"
  | "cc"
  | "quiet"
  | "ask"
  | "reply"
  | "relay"
  | "digest"
  | "wake";

export type Reason = Data.TaggedEnum<{
  delegated: { readonly facts: readonly Fact[] };
  intent: { readonly facts: readonly Fact[] };
  judge: { readonly facts: readonly Fact[] };
  joel: { readonly facts: readonly Fact[] };
  lever: { readonly facts: readonly Fact[]; readonly rule?: string };
}>;

export const Reasons = Data.taggedEnum<Reason>();

export type Verdict = Data.TaggedEnum<{
  Later: { readonly reason: Reason; readonly window: number };
  Never: { readonly reason: Reason };
  Next: { readonly reason: Reason };
  Now: { readonly reason: Reason };
}>;

export const Verdicts = Data.taggedEnum<Verdict>();

type Sender = Partial<Arrival>;

const senderOf = (arrival: Sender) =>
  arrival.sender ?? (arrival.verified === true ? arrival.from : undefined);

export const isOperator = (arrival: Sender) =>
  senderOf(arrival) === "joel" || senderOf(arrival) === "operator";

const joelVerdict = (arrival: Arrival, levers: Levers): Verdict | undefined =>
  levers.enabled === true && isOperator(arrival)
    ? Verdicts.Now({ reason: Reasons.joel({ facts: ["to"] }) })
    : undefined;

const matchesRule = (
  arrival: Arrival,
  rule: Prefs.RuleValue,
  now: number
): boolean => {
  const sender = senderOf(arrival);
  const { match } = rule;

  return (
    (rule.until === undefined || Date.parse(rule.until) > now) &&
    (match.type === undefined || match.type === (arrival.type ?? "message")) &&
    (match.project === undefined ||
      (sender?.includes("/") === true &&
        match.project === sender.split("/")[0])) &&
    (match.from === undefined ||
      (match.from.endsWith("*")
        ? sender?.startsWith(match.from.slice(0, -1)) === true
        : sender === match.from))
  );
};

export const ruleVerdict = (
  arrival: Arrival,
  rules: readonly Prefs.RuleValue[] | undefined,
  now: number
): Verdict | undefined => {
  if (
    isOperator(arrival) ||
    (arrival.kind === "ask" && arrival.copy !== true)
  ) {
    return undefined;
  }

  const rule = rules?.find((candidate) => matchesRule(arrival, candidate, now));

  if (rule === undefined) {
    return undefined;
  }

  const reason = Reasons.lever({
    facts: Match.value(rule.route).pipe(
      Match.when("digest", (): readonly Fact[] => ["digest"]),
      Match.when("quiet", (): readonly Fact[] => ["quiet"]),
      Match.orElse((): readonly Fact[] => [])
    ),
    rule: rule.id,
  });

  switch (rule.route) {
    case "wake": {
      return Verdicts.Now({ reason });
    }

    case "quiet": {
      return Verdicts.Next({ reason });
    }

    case "digest": {
      return Verdicts.Later({ reason, window: (rule.minutes ?? 1) * 60_000 });
    }

    case "hide": {
      return Verdicts.Never({ reason });
    }

    default: {
      return undefined;
    }
  }
};

export interface RuleTrace {
  readonly id: string;
  readonly expired: boolean;
  readonly matched: boolean;
  readonly route: Prefs.RuleValue["route"];
}

export interface FilterTrace {
  readonly sender: string | undefined;
  readonly bypass: "operator" | "ask" | undefined;
  readonly rules: readonly RuleTrace[];
  readonly fired: string | undefined;
  readonly verdict: Verdict | undefined;
}

const bypassOf = (arrival: Arrival): FilterTrace["bypass"] => {
  if (isOperator(arrival)) {
    return "operator";
  }

  return arrival.kind === "ask" && arrival.copy !== true ? "ask" : undefined;
};

export const filterTrace = (
  arrival: Arrival,
  rules: readonly Prefs.RuleValue[] | undefined,
  now: number
): FilterTrace => {
  const traced = (rules ?? []).map((rule) => ({
    expired: rule.until !== undefined && Date.parse(rule.until) <= now,
    id: rule.id,
    matched: matchesRule(arrival, rule, now),
    route: rule.route,
  }));

  const bypass = bypassOf(arrival);

  const verdict = ruleVerdict(arrival, rules, now);

  return {
    bypass,
    fired:
      bypass === undefined
        ? traced.find((rule) => rule.matched)?.id
        : undefined,
    rules: traced,
    sender: senderOf(arrival),
    verdict,
  };
};

const leverVerdict = (
  arrival: Arrival,
  levers: Levers,
  now: number
): Verdict | undefined => {
  if (levers.enabled !== true || levers.prefs === undefined) {
    return undefined;
  }

  const { prefs, status } = levers;
  const sender = senderOf(arrival);
  const reason = Reasons.lever({ facts: ["digest"] });

  if (sender !== undefined && prefs.refuse.includes(sender)) {
    return Verdicts.Never({ reason: Reasons.lever({ facts: [] }) });
  }

  if (sender !== undefined && prefs.allow.includes(sender)) {
    return undefined;
  }

  const digest = prefs.digest?.find((entry) => entry.name === sender);

  if (digest !== undefined) {
    return Verdicts.Later({ reason, window: digest.minutes * 60_000 });
  }

  const until =
    status?.until === undefined ? undefined : Date.parse(status.until);

  const dnd = status?.state === "dnd" && (until === undefined || until > now);

  const muted = prefs.mute.some((mute) =>
    mute.$type === "sh.mschf.ratking.attention.prefs#thread"
      ? mute.thread === arrival.thread
      : mute.group === arrival.group
  );

  return dnd || muted
    ? Verdicts.Later({
        reason,
        window: dnd && until !== undefined ? until - now : 60_000,
      })
    : undefined;
};

export const forwardNames = (
  arrival: Arrival,
  levers: Levers
): readonly string[] =>
  levers.enabled === true &&
  arrival.delegatedTo === undefined &&
  arrival.copy !== true &&
  arrival.sentBy === undefined
    ? [...new Set(levers.prefs?.forward)]
    : [];

const intent = (arrival: Arrival): Verdict => {
  const addressed = arrival.copy === true ? "cc" : "to";

  const facts: Fact[] = [
    arrival.quiet === true && arrival.kind !== "ask" ? "quiet" : addressed,
  ];

  if (arrival.kind === "ask" || arrival.kind === "reply") {
    facts.push(arrival.kind);
  }

  if (arrival.relay !== undefined) {
    facts.push("relay");
  }

  const quiet =
    (arrival.copy === true || arrival.quiet === true) &&
    arrival.kind !== "ask" &&
    (arrival.quiet === true || arrival.relay === undefined);

  if (quiet && arrival.digestMinutes !== undefined) {
    facts.push("digest");

    return Verdicts.Later({
      reason: Reasons.intent({ facts }),
      window: arrival.digestMinutes * 60_000,
    });
  }

  const reason = Reasons.intent({ facts });

  if (arrival.quiet !== true && arrival.wakeStatus !== undefined) {
    return arrival.wakeStatus === "matched" || arrival.wakeStatus === "timedOut"
      ? Verdicts.Next({ reason })
      : Verdicts.Now({ reason });
  }

  return quiet ? Verdicts.Next({ reason }) : Verdicts.Now({ reason });
};

const ownerVerdict = (arrival: Arrival, levers: Levers): Verdict | undefined =>
  levers.enabled === true &&
  levers.owner !== undefined &&
  arrival.copy !== true &&
  arrival.verified === true &&
  senderOf(arrival) === levers.owner
    ? Verdicts.Now({ reason: intent(arrival).reason })
    : undefined;

const passive = (arrival: Arrival) =>
  arrival.kind !== "ask" &&
  (arrival.quiet === true ||
    (arrival.copy === true &&
      arrival.relay === undefined &&
      arrival.routedWake !== true));

const preferredVerdict = (
  arrival: Arrival,
  levers: Levers,
  now: number,
  _turnFold: TurnFold | undefined,
  suggestion: Option.Option<Verdict>
): Verdict =>
  (arrival.routedWake === true
    ? Verdicts.Now({ reason: Reasons.intent({ facts: ["to"] }) })
    : undefined) ??
  (arrival.routedCopy === true && !isOperator(arrival)
    ? Verdicts.Next({ reason: Reasons.intent({ facts: ["quiet"] }) })
    : undefined) ??
  (arrival.delegatedTo === undefined
    ? undefined
    : Verdicts.Later({
        reason: Reasons.delegated({ facts: ["digest"] }),
        window: 60_000,
      })) ??
  joelVerdict(arrival, levers) ??
  ownerVerdict(arrival, levers) ??
  (levers.enabled === true
    ? ruleVerdict(arrival, levers.prefs?.rules, now)
    : undefined) ??
  leverVerdict(arrival, levers, now) ??
  Option.getOrUndefined(suggestion) ??
  intent(arrival);

export const attend = (
  arrival: Arrival,
  levers: Levers,
  now: number,
  turnFold: TurnFold | undefined,
  suggestion: Option.Option<Verdict>
): Verdict => {
  if (arrival.relay !== undefined && arrival.routedCopy === true) {
    const rule =
      levers.enabled === true
        ? ruleVerdict(arrival, levers.prefs?.rules, now)
        : undefined;

    const lever = leverVerdict(arrival, levers, now);

    if (rule?._tag === "Never") {
      return rule;
    }

    return (
      lever ??
      (Verdicts.$is("Later")(rule)
        ? rule
        : Verdicts.Next({ reason: Reasons.intent({ facts: ["cc"] }) }))
    );
  }

  const verdict = preferredVerdict(arrival, levers, now, turnFold, suggestion);

  if (arrival.relay !== undefined && arrival.routedWake === true) {
    return verdict;
  }

  return Verdicts.$is("Now")(verdict) && passive(arrival)
    ? intent(arrival)
    : verdict;
};

export const reasonTone = (reason: Reason): "held" | "quiet" | "woken" => {
  if (reason.facts.includes("digest")) {
    return "held";
  }

  return (reason.facts.includes("cc") || reason.facts.includes("quiet")) &&
    !reason.facts.includes("ask") &&
    !reason.facts.includes("relay")
    ? "quiet"
    : "woken";
};

export const formatReason = (reason: Reason): string => {
  if (Reasons.$is("delegated")(reason)) {
    return "held: delegated";
  }

  if (Reasons.$is("lever")(reason) && reason.rule !== undefined) {
    return `filter: ${reason.rule}`;
  }

  const tone = reasonTone(reason);

  if (tone === "held") {
    if (Reasons.$is("lever")(reason)) {
      return "held: digest";
    }

    return reason.facts.includes("quiet")
      ? "held: quiet digest"
      : "held: cc digest";
  }

  if (tone === "quiet") {
    return reason.facts.includes("quiet") ? "quiet: sender" : "quiet: cc";
  }

  if (reason.facts.includes("ask")) {
    return "woken: ask";
  }

  return reason.facts.includes("reply") ? "woken: reply" : "woken: to";
};
