import { ReplyRef } from "@rat-king/mailbox-client/payload";
import type { ReplyRefValue } from "@rat-king/mailbox-client/payload";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  identity,
  Layer,
  Option,
  Schema,
} from "effect";

import type { PendingAskValue } from "./asks.ts";
import { inboundReply, PassSource, RelaySource } from "./payload.ts";
import type { Inbound } from "./payload.ts";
import { isSealed } from "./sealed-text.ts";
import { fromTheFuture, localId, oneEach, realId } from "./shared-id.ts";

export interface Reply {
  readonly id: string;
  readonly from: string;
  readonly did: string;
  readonly body: string;
  readonly sealed?: boolean;
  readonly verified: boolean;
}

export interface Received {
  readonly threadRouter?: NonNullable<Inbound["threadRouter"]>;
  readonly via?: NonNullable<Inbound["via"]>;
  readonly originalId?: string;
  readonly sharedId?: string;
  readonly relay?: NonNullable<Inbound["relay"]>;
  readonly id: string;
  readonly from: string;
  readonly did: string;
  readonly ask: boolean;
  readonly directAsk?: boolean;
  readonly answered: boolean;
  readonly looked?: boolean;
  readonly outbound?: PendingAskValue;
  readonly preview: string;
  readonly reply?: ReplyRefValue;
  readonly ccNames?: readonly string[];
  readonly to?: string;
  readonly thread?: string;
  readonly verified?: boolean;
}

export const ThreadJournal = Schema.Array(
  Schema.Struct({
    answered: Schema.Boolean,
    ask: Schema.Boolean,
    ccNames: Schema.optionalKey(Schema.Array(Schema.String)),
    did: Schema.String,
    directAsk: Schema.optionalKey(Schema.Boolean),
    droppedThrough: Schema.optionalKey(Schema.String),
    forwardedThrough: Schema.optionalKey(Schema.String),
    from: Schema.String,
    id: Schema.String,
    looked: Schema.optionalKey(Schema.Boolean),
    originalId: Schema.optionalKey(Schema.String),
    preview: Schema.String,
    relay: Schema.optionalKey(RelaySource),
    reply: Schema.optionalKey(ReplyRef),
    sharedId: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(Schema.String),
    threadRouter: Schema.optionalKey(RelaySource),
    to: Schema.optionalKey(Schema.String),
    verified: Schema.optionalKey(Schema.Boolean),
    via: Schema.optionalKey(PassSource),
  })
);

export interface ClaimedId {
  readonly id: string;
  readonly sharedId?: string;
}

export interface Dropped {
  readonly direct: boolean;
  readonly forwarded: boolean;
}

export type Seen = "arrived" | "looked";

export interface ThreadsApi {
  readonly snapshot: Effect.Effect<typeof ThreadJournal.Type>;
  readonly restore: (
    entries: typeof ThreadJournal.Type,
    forwards?: boolean
  ) => Effect.Effect<void>;
  readonly wait: (
    id: string,
    did: string
  ) => Effect.Effect<Deferred.Deferred<Reply>>;
  readonly forget: (id: string) => Effect.Effect<void>;
  readonly settle: (inbound: Inbound) => Effect.Effect<boolean>;
  readonly remember: (inbound: Inbound, how?: Seen) => Effect.Effect<void>;
  readonly lookup: (
    id: string,
    did?: string
  ) => Effect.Effect<Option.Option<Received>>;
  readonly claim: (
    id: string,
    did: string,
    taken?: boolean
  ) => Effect.Effect<ClaimedId>;
  readonly dropped: (id: string) => Effect.Effect<Dropped>;
  readonly matching: (ref: string) => Effect.Effect<readonly Received[]>;
  readonly answer: (id: string) => Effect.Effect<void>;
  readonly pending: Effect.Effect<readonly Received[]>;
}

export const replyRecipients = (
  record: Received,
  self: string,
  replyAll = true,
  copies: readonly string[] = []
) => {
  const participants = [
    ...new Set(
      replyAll
        ? [
            record.from,
            ...(record.to === undefined ? [] : [record.to]),
            ...(record.ccNames ?? []),
          ]
        : [record.from]
    ),
  ].filter((name) => name !== self);

  return participants.length === 0
    ? participants
    : [
        ...new Set([
          ...participants,
          ...copies.filter((name) => name !== self),
        ]),
      ];
};

const keep = 200;

const RESERVATIONS = 1000;

const later = (left: string, right: string) => (left > right ? left : right);

const claimOf = (record: ClaimedId): ClaimedId =>
  record.sharedId === undefined
    ? { id: record.id }
    : { id: record.id, sharedId: record.sharedId };

const passedOn = (record: Received) =>
  record.relay !== undefined || record.threadRouter !== undefined;

const closedIn = (received: ReadonlyMap<string, Received>) =>
  [...received.values()].filter(
    (entry) => entry.looked !== true && (!entry.ask || entry.answered)
  );

const lookedIn = (received: ReadonlyMap<string, Received>) =>
  [...received.values()].filter((entry) => entry.looked === true);

export class Threads extends Context.Service<Threads, ThreadsApi>()(
  "pi-ratking/Threads"
) {}

const makeThreads = Effect.sync((): ThreadsApi => {
  const waiters = new Map<
    string,
    { readonly did: string; readonly reply: Deferred.Deferred<Reply> }
  >();

  const received = new Map<string, Received>();
  const reserved = new Map<string, string>();
  let droppedThrough = "";
  let forwardedThrough = "";

  const store = (record: Received, now: number) => {
    const before = received.get(record.id);

    if (record.looked === true && before !== undefined) {
      return;
    }

    received.delete(record.id);
    received.set(record.id, { ...record, answered: before?.answered ?? false });

    if (reserved.get(record.id) === record.did) {
      reserved.delete(record.id);
    }

    for (const entry of [
      ...closedIn(received).slice(0, -keep),
      ...lookedIn(received).slice(0, -keep),
    ]) {
      const used = realId(entry);

      received.delete(entry.id);

      if (fromTheFuture(used, now)) {
        continue;
      }

      if (passedOn(entry)) {
        forwardedThrough = later(used, forwardedThrough);
      } else {
        droppedThrough = later(used, droppedThrough);
      }
    }
  };

  const claimed = (id: string, did: string, taken: boolean): ClaimedId => {
    const mine = [...received.values()].find(
      (record) => record.did === did && realId(record) === id
    );

    if (mine !== undefined) {
      return claimOf(mine);
    }

    if (taken || received.has(id) || (reserved.get(id) ?? did) !== did) {
      return { id: localId(id, did), sharedId: id };
    }

    reserved.set(id, did);

    for (const oldest of [...reserved.keys()].slice(0, -RESERVATIONS)) {
      reserved.delete(oldest);
    }

    return { id };
  };

  return {
    answer: (id) =>
      Effect.sync(() => {
        const record = received.get(id);

        if (record !== undefined) {
          received.set(id, { ...record, answered: true });
        }
      }),
    claim: (id, did, taken = false) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => claimed(id, did, taken || fromTheFuture(id, now)))
      ),
    dropped: (id) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => ({
          direct: id <= droppedThrough || fromTheFuture(id, now),
          forwarded: id <= forwardedThrough,
        }))
      ),
    forget: (id) =>
      Effect.sync(() => {
        waiters.delete(id);
      }),
    lookup: (id, did) =>
      Effect.sync(() => {
        const entries = [...received.values()];

        return Option.fromNullishOr(
          entries.find(
            (record) => record.did === did && realId(record) === id
          ) ??
            received.get(id) ??
            entries.find((record) => record.originalId === id)
        );
      }),
    matching: (ref) =>
      Effect.sync(() => oneEach([...received.values()], ref, identity)),
    pending: Effect.sync(() =>
      [...received.values()].filter(
        (record) => record.looked !== true && record.ask && !record.answered
      )
    ),
    remember: (inbound, how) =>
      Effect.gen(function* rememberMail() {
        const now = yield* Clock.currentTimeMillis;

        const record: Received = {
          answered: false,
          ask: inbound.kind === "ask",
          did: inbound.did,
          from: inbound.from,
          id: inbound.id,
          preview: inbound.body.replaceAll(/\s+/gu, " ").slice(0, 80),
        };

        if (how === "looked") {
          Object.assign(record, { looked: true });
        }

        if (!inbound.verified) {
          Object.assign(record, { verified: false });
        }

        if (record.ask) {
          Object.assign(record, {
            directAsk:
              !inbound.cc &&
              inbound.copy !== true &&
              inbound.via === undefined &&
              inbound.relay === undefined &&
              inbound.verified,
          });
        }

        if (inbound.via !== undefined) {
          Object.assign(record, { via: inbound.via });
        }

        if (inbound.originalId !== undefined) {
          Object.assign(record, { originalId: inbound.originalId });
        }

        Object.assign(record, claimOf(inbound));

        if (inbound.ccNames !== undefined) {
          Object.assign(record, { ccNames: inbound.ccNames });
        }

        if (inbound.to !== undefined) {
          Object.assign(record, { to: inbound.to });
        }

        const reply = inboundReply(inbound);

        if (Option.isSome(reply)) {
          Object.assign(record, {
            reply: reply.value,
            thread: reply.value.root,
          });
        } else if (inbound.thread !== undefined) {
          Object.assign(record, { thread: inbound.thread });
        }

        if (inbound.threadRouter !== undefined) {
          Object.assign(record, { threadRouter: inbound.threadRouter });
        }

        if (inbound.relay !== undefined) {
          Object.assign(record, { relay: inbound.relay });
        }

        store(record, now);
      }),
    restore: (entries, forwards = false) =>
      Effect.gen(function* restoreList() {
        const now = yield* Clock.currentTimeMillis;

        received.clear();
        reserved.clear();
        droppedThrough = "";
        forwardedThrough = "";

        for (const {
          droppedThrough: direct = "",
          forwardedThrough: forwarded = "",
          ...entry
        } of entries) {
          droppedThrough = later(direct, droppedThrough);
          forwardedThrough = later(forwarded, forwardedThrough);
          received.set(entry.id, entry);
        }

        const closed = closedIn(received);

        if (
          closed.length >= keep &&
          droppedThrough === "" &&
          forwardedThrough === ""
        ) {
          droppedThrough =
            closed
              .map(realId)
              .filter((used) => !fromTheFuture(used, now))
              .toSorted()
              .at(-1) ?? "";
          forwardedThrough =
            forwards || [...received.values()].some(passedOn)
              ? (closed[0]?.id ?? "")
              : "";
        }
      }),
    settle: (inbound) =>
      Effect.gen(function* settleReply() {
        const parent = Option.map(
          inboundReply(inbound),
          (reply) => reply.parent
        );

        const waiter = Option.flatMapNullishOr(parent, (id) => waiters.get(id));

        if (Option.isNone(waiter) || waiter.value.did !== inbound.did) {
          return false;
        }

        yield* Option.match(parent, {
          onNone: () => Effect.void,
          onSome: (id) => Effect.sync(() => waiters.delete(id)),
        });

        return yield* Deferred.succeed(waiter.value.reply, {
          body: inbound.body,
          did: inbound.did,
          from: inbound.from,
          id: inbound.id,
          sealed: isSealed(inbound),
          verified: inbound.verified,
        });
      }),
    snapshot: Effect.sync(() =>
      [...received.values()].map((record, index) =>
        index === 0 && (droppedThrough !== "" || forwardedThrough !== "")
          ? { ...record, droppedThrough, forwardedThrough }
          : record
      )
    ),
    wait: (id, did) =>
      Effect.gen(function* register() {
        const reply = yield* Deferred.make<Reply>();

        waiters.set(id, { did, reply });

        return reply;
      }),
  };
});

export const threadsLayer = Layer.effect(Threads, makeThreads);
