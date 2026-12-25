import { recordType } from "@rat-king/mailbox-client";
import { decodeAgentGraphBody } from "@rat-king/ratking-client/agentgraph";
import {
  attend,
  formatReason,
  Reasons,
  Verdicts,
} from "@rat-king/ratking-client/attend";
import type { Verdict } from "@rat-king/ratking-client/attend";
import { injects } from "@rat-king/ratking-client/delivery";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import { recordRuleVerdict } from "@rat-king/ratking-client/record-visibility";
import { Option } from "effect";

export type Received = Peeked["received"];

export type VerdictTag = Verdict["_tag"];

const held = (fact: "cc" | "quiet") =>
  Verdicts.Next({ reason: Reasons.intent({ facts: [fact] }) });

const recordVerdict = (
  received: Extract<Received, { readonly record: unknown }>,
  now: number
): Verdict => {
  const filtered = recordRuleVerdict(received, now);

  if (filtered !== undefined && !Verdicts.$is("Now")(filtered)) {
    return filtered;
  }

  if (received.cc === true) {
    return held("cc");
  }

  return Option.isSome(decodeAgentGraphBody(JSON.stringify(received.record)))
    ? (filtered ?? Verdicts.Now({ reason: Reasons.intent({ facts: ["to"] }) }))
    : held("quiet");
};

export const judge = (received: Received, now: number): Verdict => {
  if ("record" in received) {
    return recordVerdict(received, now);
  }

  if (received.sentBy !== undefined) {
    return held("quiet");
  }

  const verdict = attend(
    {
      ...received,
      type: received.kind === "data" ? recordType(received.body) : "message",
    },
    received.levers ?? {},
    now,
    undefined,
    Option.none()
  );

  return Verdicts.$is("Now")(verdict) && !injects(received, false)
    ? held("quiet")
    : verdict;
};

export const direct = (received: Received) =>
  "record" in received
    ? received.cc !== true
    : received.copy !== true && !received.cc && received.quiet !== true;

export const threadRefs = (received: Received) =>
  new Set(
    [
      Option.getOrUndefined(received.replyTo),
      received.reply?.root,
      received.thread,
    ].filter((id) => id !== undefined)
  );

export const listedSender = (received: Received, senders: readonly string[]) =>
  received.verified &&
  direct(received) &&
  senders.includes(received.sender ?? received.from);

const signsAsPerson = /(?:^|\/)(?:joel(?:-[^/]*)?|operator)$/u;

export const isPerson = (sender: string, personSenders: readonly string[]) =>
  personSenders.includes(sender) || signsAsPerson.test(sender);

export const fromPerson = (
  received: Received,
  personSenders: readonly string[]
) => isPerson(received.sender ?? received.from, personSenders);

export const urgent = (
  received: Received,
  verdict: Verdict,
  ownThread: boolean,
  senders: readonly string[]
) =>
  Verdicts.$is("Now")(verdict) &&
  (listedSender(received, senders) || (ownThread && direct(received)));

export interface Judged {
  readonly verdict: Verdict;
  readonly urgent: boolean;
  readonly seenAt: number;
  readonly dueAt?: number;
}

export type Standing = "urgent" | "wake" | "ride" | "hold";

export const standing = (judged: Judged, now: number): Standing =>
  Verdicts.$match(judged.verdict, {
    Later: ({ window }): Standing =>
      (judged.dueAt ?? judged.seenAt + window) > now ? "hold" : "ride",
    Never: (): Standing => "ride",
    Next: (): Standing => "ride",
    Now: (): Standing => (judged.urgent ? "urgent" : "wake"),
  });

export const wakePlan = <A>(
  items: readonly { readonly item: A; readonly judged: Judged }[],
  now: number
) => {
  const by = (wanted: Standing) =>
    items.filter(({ judged }) => standing(judged, now) === wanted);

  const ride = by("ride");

  const urgentItems = by("urgent");

  const wake = by("wake");

  return {
    ride: ride.map(({ item }) => item),
    trigger: urgentItems.length > 0 || wake.length > 0,
    urgent: urgentItems.map(({ item }) => item),
    wake: wake.map(({ item }) => item),
  };
};

export const reasonText = (verdict: Verdict) => formatReason(verdict.reason);
