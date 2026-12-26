import { Reasons, Verdicts } from "@rat-king/ratking-client/attend";
import type { Reason, Verdict } from "@rat-king/ratking-client/attend";
import { DIGEST_REASON } from "@rat-king/ratking-client/delivery";
import type { ShownAs } from "@rat-king/ratking-client/shared-id";
import { Data, Option, Schema } from "effect";

export const MAIL_MESSAGE = "ratking_message";

export const DIGEST_MESSAGE = "ratking_cc_digest";

export const WAKE_MESSAGE = "ratking_wake";

export const WAKE_REASON = Reasons.intent({ facts: ["wake"] });

export const DEFAULT_DIGEST_MINUTES = 30;

export const MAIL_HOLD_MS = 2 * 60_000;

export const expiresDuringHold = (expiresAt: string | undefined, now: number) =>
  expiresAt !== undefined && Date.parse(expiresAt) <= now + MAIL_HOLD_MS;

export type DeliverAs = "followUp" | "nextTurn" | "steer";

export type Hold = DeliverAs | "digest";

export type Disposition = Data.TaggedEnum<{
  Inject: { readonly hold: Hold };
  // oxlint-disable-next-line typescript/no-generated-empty-object-type -- Effect TaggedEnum requires an intentionally empty payload for this tag-only variant.
  Settle: Record<never, never>;
}>;

export const Dispositions = Data.taggedEnum<Disposition>();

export const verdictToHold = (verdict: Verdict): Disposition =>
  Verdicts.$match(verdict, {
    Later: () => Dispositions.Inject({ hold: "digest" }),
    Never: () => Dispositions.Settle(),
    Next: () => Dispositions.Inject({ hold: "nextTurn" }),
    Now: () => Dispositions.Inject({ hold: "steer" }),
  });

export interface DeliveryHost<A> {
  readonly inject: (hold: Hold) => A;
  readonly settle: () => A;
}

export const applyDelivery = <A>(
  decision: Disposition,
  host: DeliveryHost<A>
): A => {
  if (Dispositions.$is("Inject")(decision)) {
    return host.inject(decision.hold);
  }

  return host.settle();
};

export type DigestVariant = "cc" | "wake";

export interface PendingMail {
  readonly cc?: boolean;
  readonly canRead?: (() => boolean) | undefined;
  readonly presentation?:
    | ((bodyLimit?: number) => {
        readonly content: string;
        readonly details: unknown;
      })
    | undefined;
  readonly coalesce?: boolean;
  readonly customType?: "ratking_record_notice";
  readonly notice?: string | undefined;
  readonly holdUntil?: number | undefined;
  readonly expiring?: boolean;
  readonly watch?: string;
  readonly wake?: boolean;
  readonly wakeSender?: string;
  readonly content: string;
  readonly deliverAs?: Hold;
  readonly details: unknown;
  readonly digestMinutes?: number | undefined;
  readonly notBefore?: number | undefined;
  readonly reason?: Reason;
  readonly id: string;
  readonly line?: string;
}

export const digestLabel = (reason: Reason = DIGEST_REASON) => {
  if (!Reasons.$is("intent")(reason) || !reason.facts.includes("digest")) {
    return "digest";
  }

  if (reason.facts.includes("quiet")) {
    return "quiet digest";
  }

  return reason.facts.includes("cc") ? "cc digest" : "digest";
};

export const digestReason = (mails: readonly PendingMail[]): Reason => {
  if (
    mails.every(
      (mail) =>
        (mail.reason === undefined || Reasons.$is("intent")(mail.reason)) &&
        (mail.cc ?? (mail.reason ?? DIGEST_REASON).facts.includes("cc"))
    )
  ) {
    return DIGEST_REASON;
  }

  if (
    mails.every(
      (mail) =>
        mail.reason?.facts.includes("quiet") === true &&
        !Reasons.$is("lever")(mail.reason)
    )
  ) {
    return Reasons.intent({ facts: ["quiet", "digest"] });
  }

  return Reasons.lever({ facts: ["digest"] });
};

const ShownMail = Schema.Struct({
  customType: Schema.Literals([MAIL_MESSAGE, "ratking_record_notice"]),
  details: Schema.Struct({ id: Schema.String }),
});

const ShownDigest = Schema.Struct({
  customType: Schema.Literals([DIGEST_MESSAGE, WAKE_MESSAGE]),
  details: Schema.Struct({ ids: Schema.Array(Schema.String) }),
});

const ShownArbited = Schema.Struct({
  customType: Schema.Literals([DIGEST_MESSAGE, WAKE_MESSAGE]),
  details: Schema.Struct({
    followUpId: Schema.String,
    receipt: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  }),
});

export interface SessionMessage {
  readonly customType?: string;
  readonly details?: unknown;
  readonly role: string;
}

interface Carried {
  readonly customType: string;
  readonly details?: unknown;
}

const decodeMail = Schema.decodeUnknownOption(ShownMail);

const decodeDigest = Schema.decodeUnknownOption(ShownDigest);

const decodeArbited = Schema.decodeUnknownOption(ShownArbited);

const shownIn = (value: Carried): readonly string[] => {
  switch (value.customType) {
    case MAIL_MESSAGE:
    case "ratking_record_notice": {
      const mail = decodeMail(value);

      return Option.isSome(mail) ? [mail.value.details.id] : [];
    }

    case DIGEST_MESSAGE:
    case WAKE_MESSAGE: {
      const digest = decodeDigest(value);

      if (Option.isSome(digest)) {
        return digest.value.details.ids;
      }

      const arbited = decodeArbited(value);

      return Option.isSome(arbited) ? arbited.value.details.receipt.ids : [];
    }

    default: {
      return [];
    }
  }
};

export const shownIds = (message: SessionMessage): readonly string[] =>
  message.role === "custom" && message.customType !== undefined
    ? shownIn({ customType: message.customType, details: message.details })
    : [];

const ShownParty = Schema.Struct({
  did: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  id: Schema.String,
});

const ShownParties = Schema.Struct({ messages: Schema.Array(Schema.Unknown) });

const ArbitedParties = Schema.Struct({ receipt: ShownParties });

const decodeParty = Schema.decodeUnknownOption(ShownParty);

const decodeParties = Schema.decodeUnknownOption(ShownParties);

const decodeArbitedParties = Schema.decodeUnknownOption(ArbitedParties);

const partiesIn = ({ details }: Carried) => {
  const listed = decodeParties(details).pipe(
    Option.orElse(() =>
      Option.map(decodeArbitedParties(details), ({ receipt }) => receipt)
    )
  );

  return [
    details,
    ...(Option.isSome(listed) ? listed.value.messages : []),
  ].flatMap((item) => Option.toArray(decodeParty(item)));
};

export interface HistoryEntry {
  readonly customType?: string;
  readonly details?: unknown;
  readonly type: string;
}

type Senders = Map<string, ShownAs>;

const sendersOf = new WeakMap<ReadonlySet<string>, Senders>();

class ShownIndex extends Set<string> {
  readonly order = new Map<string, number>();
  readonly senders: Senders = new Map();

  constructor() {
    super();
    sendersOf.set(this, this.senders);
  }

  record(entry: Carried) {
    if (entry.customType === "ratking_waiting_list") {
      return;
    }

    for (const id of shownIn(entry)) {
      if (!this.has(id)) {
        this.order.set(id, this.size);
        this.add(id);
      }
    }

    for (const { did, from, id } of partiesIn(entry)) {
      if (did !== undefined) {
        this.senders.set(id, { did });
      } else if (from !== undefined && !this.senders.has(id)) {
        this.senders.set(id, { name: from });
      }
    }
  }
}

export const shownAs = (
  shown: ReadonlySet<string>,
  id: string
): ShownAs | undefined =>
  shown.has(id) ? (sendersOf.get(shown)?.get(id) ?? {}) : undefined;

export const shownCursor = () => {
  let index = new ShownIndex();
  let through = 0;
  let tail: HistoryEntry | undefined;

  return (entries: readonly HistoryEntry[]): ReadonlySet<string> => {
    if (through > 0 && entries[through - 1] !== tail) {
      index = new ShownIndex();
      through = 0;
    }

    for (; through < entries.length; through += 1) {
      const entry = entries[through];

      if (entry?.type === "custom_message" && entry.customType !== undefined) {
        index.record({
          customType: entry.customType,
          details: entry.details,
        });
      }
    }

    tail = entries.at(-1);

    return index;
  };
};

export const shownInHistory = (
  entries: readonly HistoryEntry[]
): ReadonlySet<string> => {
  const index = shownCursor()(entries);
  const shown = new Set(index);

  sendersOf.set(shown, new Map(sendersOf.get(index)));

  return shown;
};

export const shownPending = (
  shown: ReadonlySet<string>,
  sources: readonly Iterable<string>[]
) => {
  const matches = new Set<string>();

  for (const source of sources) {
    for (const id of source) {
      if (shown.has(id)) {
        matches.add(id);
      }
    }
  }

  if (matches.size < 2) {
    return matches;
  }

  if (shown instanceof ShownIndex) {
    return [...matches].toSorted(
      (a, b) => (shown.order.get(a) ?? 0) - (shown.order.get(b) ?? 0)
    );
  }

  return [...shown].filter((id) => matches.has(id));
};

export interface FlushDelivery {
  readonly deliverAs: DeliverAs;
  readonly triggerTurn: boolean;
}

export const NEXT_TURN_DELIVERY: FlushDelivery = {
  deliverAs: "nextTurn",
  triggerTurn: false,
};

export const DISPLAY_ONLY: FlushDelivery = {
  deliverAs: "followUp",
  triggerTurn: false,
};

export const DIGEST_WAKE_DELIVERY: FlushDelivery = {
  deliverAs: "followUp",
  triggerTurn: true,
};

const ruleDigest = (mail: PendingMail) =>
  mail.reason !== undefined &&
  Reasons.$is("lever")(mail.reason) &&
  mail.reason.rule !== undefined &&
  mail.reason.facts.includes("digest");

export interface MailHost {
  readonly digest: (
    mails: readonly PendingMail[],
    variant?: DigestVariant,
    delivery?: FlushDelivery
  ) => void;
  readonly show: (
    pending: PendingMail,
    deliverAs: DeliverAs,
    triggerTurn?: boolean
  ) => void;
}

const held = (mail: PendingMail) => mail.deliverAs === "digest";

const intervalMs = (mails: readonly PendingMail[]) =>
  Math.min(
    ...mails.map((mail) =>
      mail.notBefore === undefined
        ? (mail.digestMinutes ?? DEFAULT_DIGEST_MINUTES)
        : Infinity
    )
  ) * 60_000;

const cadence = (mail: PendingMail) =>
  mail.cc === true &&
  mail.notBefore !== undefined &&
  mail.digestMinutes !== undefined
    ? mail.digestMinutes * 60_000
    : undefined;

export const inbox = (host: MailHost) => {
  const pending = new Map<string, PendingMail>();
  const digested = new Set<string>();
  const lastByCadence = new Map<number, number>();
  let last = Option.none<number>();

  return {
    clear: () => {
      pending.clear();
      digested.clear();
      lastByCadence.clear();
      last = Option.none();
    },
    empty: () => pending.size === 0,
    flushHeld: (now: number, boundary = false, delivery = DISPLAY_ONLY) => {
      const due = [...pending.values()].filter(
        (mail) =>
          mail.holdUntil !== undefined &&
          ((boundary && !held(mail)) || now >= mail.holdUntil) &&
          !digested.has(mail.id)
      );

      for (const mail of due) {
        digested.add(mail.id);
      }

      if (due.length === 1 && due[0]?.deliverAs === "nextTurn") {
        host.show(due[0], delivery.deliverAs, delivery.triggerTurn);
      } else if (due.length > 0) {
        host.digest(due.toReversed(), "cc", delivery);
      }
    },
    flushNext: (delivery: FlushDelivery = NEXT_TURN_DELIVERY) => {
      const due = [...pending.values()].filter(
        (mail) =>
          mail.deliverAs === "nextTurn" &&
          mail.coalesce === true &&
          !digested.has(mail.id)
      );

      if (due.length === 0) {
        return;
      }

      if (due.length === 1 && due[0] !== undefined && due[0].wake !== true) {
        host.show(due[0], delivery.deliverAs, delivery.triggerTurn);
      } else {
        host.digest(due, "wake", delivery);
      }

      for (const mail of due) {
        if (pending.has(mail.id)) {
          digested.add(mail.id);
        }
      }
    },
    ids: function* ids() {
      yield* pending.keys();
      yield* digested;
    },
    shown: (id: string) => {
      pending.delete(id);
      digested.delete(id);
    },
    take: (taken: PendingMail, hold: Hold) => {
      if (pending.has(taken.id)) {
        return;
      }

      const mail = { ...taken, deliverAs: hold };

      pending.set(mail.id, mail);

      const delivery = hold;

      if (
        mail.expiring === true &&
        (delivery === "nextTurn" || delivery === "digest")
      ) {
        digested.add(mail.id);
        host.show(mail, "followUp", false);
      } else if (
        delivery !== "digest" &&
        !(delivery === "nextTurn" && mail.coalesce === true)
      ) {
        digested.add(mail.id);
        host.show(mail, delivery);
      }
    },
    tick: (now: number) => {
      const heldItems = [...pending.values()].filter(
        (mail) => held(mail) && !digested.has(mail.id)
      );

      const due = heldItems.filter(
        (mail) => mail.notBefore === undefined || now >= mail.notBefore
      );

      if (Option.isNone(last)) {
        last = Option.some(now);

        return;
      }

      const lastAt = last.value;

      const readyCadences = new Set<number>();

      for (const mail of due) {
        const window = cadence(mail);

        if (
          window !== undefined &&
          now - (lastByCadence.get(window) ?? -Infinity) >= window
        ) {
          readyCadences.add(window);
        }
      }

      const interval = intervalMs(due);

      const ready = heldItems.filter((mail) => {
        const window = cadence(mail);

        if (window !== undefined) {
          return readyCadences.has(window);
        }

        return mail.notBefore === undefined
          ? now - lastAt >= interval
          : now >= mail.notBefore;
      });

      if (ready.length === 0) {
        return;
      }

      last = Option.some(now);

      for (const window of readyCadences) {
        lastByCadence.set(window, now);
      }

      for (const mail of ready) {
        digested.add(mail.id);
      }

      const quiet = ready.filter((mail) => !ruleDigest(mail));
      const waking = ready.filter(ruleDigest);

      for (const [batch, delivery] of [
        [quiet, DISPLAY_ONLY],
        [waking, DIGEST_WAKE_DELIVERY],
      ] as const) {
        if (batch.length > 0) {
          host.digest(
            batch.toReversed(),
            batch.every((mail) => mail.wake === true) ? "wake" : "cc",
            delivery
          );
        }
      }
    },
    withdraw: (watch: string, sender: string): readonly string[] => {
      const ids = [...pending.values()].flatMap((mail) =>
        mail.watch === watch &&
        mail.wakeSender === sender &&
        !digested.has(mail.id)
          ? [mail.id]
          : []
      );

      for (const id of ids) {
        pending.delete(id);
      }

      return ids;
    },
  };
};

export { digestFor } from "@rat-king/ratking-client/digest";
