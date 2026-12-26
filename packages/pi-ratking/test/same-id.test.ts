import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { layer, RatKingMailbox, tid } from "@rat-king/mailbox-client";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import {
  AskFailed,
  Inbox,
  isMessageId,
  RatKing,
} from "@rat-king/ratking-client/ratking";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import { RelayRecord } from "@rat-king/ratking-client/relay";
import {
  CLOSED,
  localId,
  oneEach,
  realId,
  refParts,
} from "@rat-king/ratking-client/shared-id";
import type { ShownAs, ShownBy } from "@rat-king/ratking-client/shared-id";
import {
  ThreadJournal,
  Threads,
  threadsLayer,
} from "@rat-king/ratking-client/threads";
import {
  Clock,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Queue,
  Schema,
  Struct,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { ackMailbox } from "./failed-ack-fixture.ts";
import { startReader } from "./successor-fixture.ts";
import { eventually, within } from "./watched-clock.ts";

const roots = { other: "3m7x2ka4xv22a", peer: "3m7x2ka4xv22b" };

const question = (who: keyof typeof roots) => ({
  kind: "ask" as const,
  reply: { parent: roots[who], root: roots[who] },
});

const HISTORY = 200;

const front = (name: string, to: string) => ({
  relays: [{ fallbackMinutes: 10, mode: "front" as const, name, to }],
});

const idAt = (index: number) => tid(1_700_000_000_000 + index, 1);

type Box = Effect.Success<ReturnType<typeof ackMailbox>>;

const open = Effect.fn("Test.openReader")(function* open(
  box: Box,
  session: string
) {
  const reader = yield* startReader(box.layer, {
    alive: () => false,
    env: Option.some("tester"),
    pane: Option.none(),
    pid: 1,
    session,
  });

  yield* within("the reader to go live", reader.live);

  return {
    ...reader,
    next: within("a message to be shown", Queue.take(reader.deliveries)),
  };
});

const answered = Effect.fn("Test.answered")(function* answered(
  box: Box,
  who: "other" | "peer"
) {
  const envelope = box.sent.at(-1);

  if (envelope === undefined) {
    return yield* Effect.die("nothing was sent");
  }

  expect(envelope.aad.recipientDid).toBe(box.people[who].did);

  return yield* RatKingMailbox.use((mailbox) => mailbox.open(envelope)).pipe(
    Effect.provide(
      layer({
        documents: Object.values(box.documents),
        endpoint: "https://mailbox.example.invalid",
        identity: box.people[who],
        serviceDid: "did:web:mailbox.example.invalid",
      }).pipe(Layer.provide(FetchHttpClient.layer))
    )
  );
});

const attach = Effect.fn("Test.attach")(function* attach(box: Box) {
  const context = yield* Layer.build(box.layer);
  const king = yield* RatKing.pipe(Effect.provideContext(context));

  yield* king
    .run(
      {
        alive: () => false,
        env: Option.some("tester"),
        pane: Option.none(),
        pid: 1,
        reads: false,
        session: "same-id",
      },
      () => Effect.void
    )
    .pipe(Effect.provideContext(context));

  const inbox = yield* Inbox.pipe(Effect.provideContext(context));

  return { context, inbox, king };
});

const relaying = Effect.fn("Test.relaying")(function* relaying(
  box: Box,
  shownBy: ShownBy = () => Effect.undefined
) {
  const { context, inbox } = yield* attach(box);
  const relayed: (readonly [string, string])[] = [];
  const ready = yield* Deferred.make<boolean>();

  yield* inbox
    .follow(
      ({ received }) =>
        Effect.sync(() => {
          relayed.push([received.did, received.id]);
        }),
      {
        reader: "t3-relay",
        ready: Deferred.succeed(ready, true).pipe(Effect.asVoid),
        retrying: Effect.void,
        session: "same-id",
        shownBy,
      }
    )
    .pipe(Effect.provideContext(context), Effect.forkScoped);
  yield* within("the relay to be ready", Deferred.await(ready));

  return relayed;
});

it.live.prop(
  "two senders who use the same id both reach Pi in either order; each message keeps its own id through a restart, each reply goes to its own sender with the id that sender knows, and a reply to the shared id alone is refused",
  {
    acknowledged: Schema.Boolean,
    first: Schema.Literals(["other", "peer"]),
    restart: Schema.Literals(["none", "reload", "successor"]),
  },
  ({ acknowledged, first, restart }) =>
    Effect.gen(function* prove() {
      const second = first === "peer" ? "other" : "peer";
      const box = yield* ackMailbox();
      let pi = yield* open(box, "one");

      const shared = yield* box.add(first, question(first));
      yield* box.add(second, question(second), "sent", shared);

      const shown = [yield* pi.next, yield* pi.next];

      const labels = shown.map(({ inbound }): readonly [string, string] => [
        inbound.from,
        inbound.id,
      ]);

      const own = new Map(labels);
      expect([...own.keys()]).toEqual([first, second]);
      expect(own.get(first)).toBe(shared);
      expect(own.get(second)).not.toBe(shared);

      if (acknowledged) {
        yield* Effect.all(shown.map(({ ack }) => ack));
        yield* eventually(
          "both acknowledgements",
          () => box.ackedKeys.length === 2
        );
        expect(box.ackedKeys).toEqual([
          `${box.people[first].did} ${shared}`,
          `${box.people[second].did} ${shared}`,
        ]);
      }

      if (restart !== "none") {
        yield* pi.stop;
        pi = yield* open(box, restart === "reload" ? "one" : "two");
      }

      if (restart !== "none" && !acknowledged) {
        yield* box.redeliver;
        const again = [yield* pi.next, yield* pi.next];
        expect(
          new Map(again.map(({ inbound }) => [inbound.from, inbound.id]))
        ).toEqual(own);
      }

      const before = box.sent.length;

      const refused = yield* pi.king
        .reply(shared, "to whom?")
        .pipe(Effect.flip);

      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(refused.reason).toContain("peer");
      expect(refused.reason).toContain("other");
      expect(box.sent).toHaveLength(before);

      for (const who of [first, second] as const) {
        const named = yield* pi.king.reply(shared, "by name", {
          encrypt: false,
          to: who,
        });

        expect(named.to).toBe(who);
        const opened = yield* answered(box, who);
        expect(opened.replyTo).toEqual({
          messageId: shared,
          senderDid: box.people[who].did,
        });

        const payload = yield* Schema.decodeEffect(PayloadJson)(opened.body);
        expect(payload.reply).toEqual({ parent: shared, root: roots[who] });
      }

      const direct = yield* pi.king.reply(own.get(second) ?? "", "by own id", {
        encrypt: false,
      });

      expect(direct.to).toBe(second);
      expect((yield* answered(box, second)).replyTo?.messageId).toBe(shared);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 60_000 }
);

it.live(
  "a stranger who reuses the id of a question Pi asked can't answer it, close it or receive a follow-up to it",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const pi = yield* open(box, "one");

      const asked = yield* pi.king.ask("peer", "question", undefined, {
        wait: false,
      });

      const { id } = asked.delivered;
      yield* box.add("other", { kind: "reply", replyTo: id }, "sent", id);
      const { ack, inbound } = yield* pi.next;
      expect(inbound.from).toBe("other");
      expect(inbound.id).not.toBe(id);
      yield* ack;

      const before = box.sent.length;
      const refused = yield* pi.king.reply(id, "follow-up").pipe(Effect.flip);
      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(before);
      expect(
        (yield* pi.king.pending).flatMap(({ outbound }) =>
          outbound === undefined ? [] : [outbound.id, outbound.state]
        )
      ).toEqual([id, "pending"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each([true, false])(
  "once Pi has dropped a message from its reply list, a reply to its id asks the mailbox who else used it, and is refused when the mailbox does not answer; newer mail needs no question (mailbox answers: %s)",
  (answers) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const pi = yield* open(box, "one");

      const show = pi.next.pipe(
        Effect.tap(({ ack }) => ack),
        Effect.map(({ inbound }) => inbound.id)
      );

      const old = yield* box.add("peer");
      expect(yield* show).toBe(old);
      const alone = yield* box.add("other");
      expect(yield* show).toBe(alone);

      for (let count = 0; count < HISTORY; count += 1) {
        const id = yield* box.add("peer");
        expect(yield* show).toBe(id);
      }

      yield* box.add("other", {}, "sent", old);
      yield* show;
      const newest = yield* box.add("peer");
      expect(yield* show).toBe(newest);
      yield* eventually(
        "every acknowledgement",
        () => box.ackedKeys.length === HISTORY + 4
      );
      box.outage(!answers);

      const refused = yield* pi.king.reply(old, "to whom?").pipe(Effect.flip);

      expect(refused.reason).toContain(
        answers ? localId(old, box.people.peer.did) : "Name the person with to"
      );
      expect(box.sent).toHaveLength(0);
      expect((yield* pi.king.reply(newest, "as usual")).to).toBe("peer");

      const named = pi.king.reply(old, "by name", {
        encrypt: false,
        to: "peer",
      });

      if (answers) {
        expect((yield* named).to).toBe("peer");
        expect((yield* answered(box, "peer")).replyTo?.messageId).toBe(old);
      } else {
        expect((yield* Effect.flip(named)).reason).toContain(
          "Could not check whether peer used"
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.prop(
  "the T3 relay and the command line tell two messages with one id apart, and agree on which is which",
  { first: Schema.Literals(["other", "peer"]) },
  ({ first }) =>
    Effect.gen(function* prove() {
      const second = first === "peer" ? "other" : "peer";
      const box = yield* ackMailbox();
      const relayed = yield* relaying(box);
      const shared = yield* box.add(first, question(first));
      yield* box.add(second, question(second), "sent", shared);
      yield* eventually("both messages", () => relayed.length === 2);

      const own = new Map(relayed);
      expect(own.get(box.people[first].did)).toBe(shared);
      expect(own.get(box.people[second].did)).not.toBe(shared);

      const cli = yield* attach(box);
      const page = yield* cli.inbox.peek({ all: true });
      expect(
        new Map(
          page.messages.map(({ received }) => [received.did, received.id])
        )
      ).toEqual(own);

      const refused = yield* cli.king
        .reply(shared, "to whom?")
        .pipe(Effect.flip);

      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(0);

      yield* cli.king.reply(
        own.get(box.people[second].did) ?? "",
        "by own id",
        {
          encrypt: false,
        }
      );
      expect((yield* answered(box, second)).replyTo?.messageId).toBe(shared);
      yield* cli.king.reply(shared, "by name", { encrypt: false, to: first });
      expect((yield* answered(box, first)).replyTo?.messageId).toBe(shared);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.live(
  "mail the relay can't verify never takes the id of a later genuine message",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const relayed = yield* relaying(box);
      const shared = yield* box.add("stranger");
      yield* box.add("peer", {}, "sent", shared);
      yield* eventually("both messages", () => relayed.length === 2);

      const own = new Map(relayed);
      expect(own.get(box.people.stranger.did)).not.toBe(shared);
      expect(own.get(box.people.peer.did)).toBe(shared);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each(["follow", "hold", "peek", "pi"] as const)(
  "a message and a typed record that share an id are both shown, each with its sender and the real id (%s)",
  (way) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const pi = way === "pi" ? yield* open(box, "one") : undefined;
      const shared = yield* box.add("peer");
      yield* box.add(
        "other",
        {},
        "sent",
        shared,
        JSON.stringify({ $type: "sh.example.desk.answer", body: "record" })
      );
      const seen: (readonly [string, string, boolean])[] = [];

      const show = ({ received }: Pick<Peeked, "received">) =>
        Effect.sync(() => {
          seen.push([received.did, realId(received), "record" in received]);
        });

      const session = { session: "same-id" };

      if (pi === undefined) {
        const { context, inbox } = yield* attach(box);

        const read = Match.value(way).pipe(
          Match.when("follow", () =>
            inbox
              .follow(show, {
                reader: "t3-relay",
                ready: Effect.void,
                retrying: Effect.void,
                ...session,
              })
              .pipe(
                Effect.forkScoped,
                Effect.andThen(
                  eventually("both messages", () => seen.length === 2)
                )
              )
          ),
          Match.when("hold", () => inbox.hold(show, session)),
          Match.when("peek", () =>
            inbox
              .peek({ all: true })
              .pipe(
                Effect.flatMap(({ messages }) => Effect.all(messages.map(show)))
              )
          ),
          Match.orElse(() => Effect.void)
        );

        yield* within("the inbox to be read", read).pipe(
          Effect.provideContext(context)
        );
      } else {
        for (const { inbound } of [yield* pi.next, yield* pi.next]) {
          yield* show({ received: inbound });
        }
      }

      expect(seen).toEqual([
        [box.people.peer.did, shared, false],
        [box.people.other.did, shared, true],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each([true, false])(
  "once the first message has left the reply list, a reply to its id is refused until it names the person, and newer mail is answered as usual (relay first: %s)",
  (relayFirst) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const relayed = relayFirst ? yield* relaying(box) : [];
      const old = yield* box.add("peer");

      const later = yield* Effect.forEach(Array.from({ length: HISTORY }), () =>
        box.add("peer")
      );

      yield* box.add("other", {}, "sent", old);

      if (relayFirst) {
        yield* eventually(
          "every message",
          () => relayed.length === HISTORY + 2
        );
        expect(relayed.at(-1)?.[0]).toBe(box.people.other.did);
      }

      const cli = yield* attach(box);
      const page = yield* cli.inbox.peek({ all: true });
      const ids = page.messages.map(({ received }) => received.id);
      expect(ids.slice(1, -1)).toEqual(later);

      const refused = yield* cli.king.reply(old, "to whom?").pipe(Effect.flip);

      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(0);

      for (const who of ["peer", "other"] as const) {
        const named = yield* cli.king.reply(old, "by name", {
          encrypt: false,
          to: who,
        });

        expect(named.to).toBe(who);
        expect((yield* answered(box, who)).replyTo).toEqual({
          messageId: old,
          senderDid: box.people[who].did,
        });
      }

      const newest = later.at(-1) ?? "";
      expect((yield* cli.king.reply(newest, "as usual")).to).toBe("peer");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each(["opened", "closed", "alone"] as const)(
  "an old question is answered to its sender and refused to anyone who never used its id, while a second person who did use it counts even if their message can't be opened (second message: %s)",
  (theirs) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const pi = yield* open(box, "one");

      const show = pi.next.pipe(
        Effect.tap(({ ack }) => ack),
        Effect.asVoid
      );

      const old = yield* theirs === "alone"
        ? box.add("other", { kind: "ask" })
        : box.add("peer");

      yield* show;

      for (let count = 0; count <= HISTORY; count += 1) {
        yield* box.add("other");
        yield* show;
      }

      if (theirs !== "alone") {
        yield* box.add("other", {}, "sent", old);
        yield* show;
      }

      if (theirs === "closed") {
        yield* box.spoil("peer", old);
      }

      const unnamed = pi.king.reply(old, "to whom?");

      if (theirs === "alone") {
        for (const down of [true, false]) {
          box.outage(down);

          const wrong = yield* pi.king
            .reply(old, "for the other", { to: "peer" })
            .pipe(Effect.flip);

          expect(wrong.reason).toContain(
            down
              ? "Could not check whether peer used"
              : "Reply goes to other, not peer"
          );
        }

        expect(box.sent).toHaveLength(0);
        expect((yield* unnamed).to).toBe("other");

        return;
      }

      const refused = yield* Effect.flip(unnamed);
      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");

      for (const who of ["peer", "other"] as const) {
        expect(refused.reason).toContain(localId(old, box.people[who].did));
      }

      expect(refused.reason.includes(CLOSED)).toBe(theirs === "closed");
      expect(box.sent).toHaveLength(0);

      const named = yield* pi.king.reply(old, "by name", {
        encrypt: false,
        to: "peer",
      });

      expect(named.to).toBe("peer");
      expect((yield* answered(box, "peer")).replyTo?.messageId).toBe(old);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

const Marked = Schema.fromJsonString(ThreadJournal);

const Released70 = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct(
      Struct.omit(ThreadJournal.value.fields, [
        "droppedThrough",
        "forwardedThrough",
      ])
    )
  )
);

it.live.each(["nobody", "a front desk"] as const)(
  "a reply list saved by release 70 answers an old question unless forwarded mail could have used its id (mail comes through %s)",
  (through) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox(
        through === "nobody" ? {} : front("other", "tester")
      );

      const pi = yield* open(box, "one");

      const show = pi.next.pipe(
        Effect.tap(({ ack }) => ack),
        Effect.asVoid
      );

      const old = yield* box.add("peer", { kind: "ask" });
      yield* show;

      for (let count = 0; count < HISTORY + 1; count += 1) {
        yield* box.add("peer");
        yield* show;
      }

      yield* pi.stop;
      const fs = yield* FileSystem.FileSystem;
      const file = `${box.state}/threads/tester.json`;

      const text = yield* fs.readFileString(file);
      const [first] = yield* Schema.decodeEffect(Marked)(text);
      expect(first?.droppedThrough).toBeDefined();
      const entries = yield* Schema.decodeEffect(Released70)(text);
      yield* fs.writeFileString(
        file,
        yield* Schema.encodeEffect(Released70)(entries)
      );

      const later = yield* open(box, "two");
      const reply = later.king.reply(old, "the answer");

      if (through === "nobody") {
        expect((yield* reply).to).toBe("peer");
      } else {
        const refused = yield* Effect.flip(reply);
        expect(Schema.is(AskFailed)(refused) && refused.code).toBe(
          "AmbiguousId"
        );
        expect(box.sent).toHaveLength(0);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

type Holders = Readonly<Record<string, ShownAs>>;

const holding: readonly (readonly [
  string,
  (box: Box, id: string) => Holders,
  boolean,
])[] = [
  ["nobody", () => ({}), true],
  ["the same DID", (box, id) => ({ [id]: { did: box.people.peer.did } }), true],
  [
    "another DID",
    (box, id) => ({ [id]: { did: box.people.other.did } }),
    false,
  ],
  ["the same name", (_, id) => ({ [id]: { name: "peer" } }), true],
  ["another name", (_, id) => ({ [id]: { name: "other" } }), false],
  ["a name nobody has now", (_, id) => ({ [id]: { name: "gone" } }), false],
  ["somebody unknown", (_, id) => ({ [id]: {} }), false],
  [
    "the same DID, but under its own id",
    (box, id) => ({
      [localId(id, box.people.peer.did)]: { did: box.people.peer.did },
    }),
    false,
  ],
];

it.live.each(holding)(
  "mail keeps its id only if the reader never showed that id for anyone else (shown for %s)",
  ([, holders, keeps]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const id = idAt(1);
      const held = holders(box, id);

      const relayed = yield* relaying(box, (shown) =>
        Effect.succeed(held[shown])
      );

      yield* box.add("peer", {}, "sent", id);
      yield* eventually("the message", () => relayed.length === 1);
      expect(relayed[0]?.[1]).toBe(
        keeps ? id : localId(id, box.people.peer.did)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

const forwardOf = (did: string, id: string) =>
  JSON.stringify({
    $type: "sh.mschf.ratking.relay#message",
    body: "forwarded",
    cc: false,
    did,
    encrypted: false,
    from: "third",
    id,
    kind: "message",
    label: null,
    replyTo: null,
    summary: null,
    verified: true,
  });

const Forwarded = Schema.fromJsonString(RelayRecord);

it.live.each(["own", "future", "shared"] as const)(
  "a front desk forwards mail with the id its sender knows, whatever id the desk itself shows (%s id)",
  (kind) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox(front("tester", "other"));
      const pi = yield* open(box, "one");

      const asked =
        kind === "shared"
          ? (yield* pi.king.ask("other", "question", undefined, {
              wait: false,
            })).delivered.id
          : undefined;

      const before = box.sent.length;

      const id = yield* box.add(
        "peer",
        { kind: "ask" },
        "sent",
        kind === "future"
          ? tid((yield* Clock.currentTimeMillis) + 90_000, 1)
          : asked
      );

      yield* eventually("the forward", () => box.sent.length === before + 1);

      const forward = yield* Schema.decodeEffect(Forwarded)(
        (yield* answered(box, "other")).body
      );

      expect(forward.id).toBe(id);
      expect(forward.did).toBe(box.people.peer.did);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each([true, false])(
  "once forwarded mail has left the reply list, someone who later uses its id directly never receives the reply to it (still listed: %s)",
  (listed) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox(front("other", "tester"));
      const pi = yield* open(box, "one");
      const shown = pi.next.pipe(Effect.tap(({ ack }) => ack));
      const id = tid((yield* Clock.currentTimeMillis) - 60_000, 1);
      const third = "did:web:third.agents.example.invalid";
      yield* box.add("other", {}, "sent", undefined, forwardOf(third, id));
      const { inbound } = yield* shown;
      expect([inbound.did, inbound.id]).toEqual([third, id]);
      const newer = listed ? 1 : HISTORY;

      for (let count = 0; count < newer; count += 1) {
        yield* box.add("peer");
        yield* shown;
      }

      const before = box.sent.length;
      yield* box.add("peer", {}, "sent", id);
      const direct = yield* shown;
      expect(direct.inbound.from).toBe("peer");
      const refused = yield* pi.king.reply(id, "to whom?").pipe(Effect.flip);
      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(refused.reason.includes("from third")).toBe(listed);
      expect(box.sent).toHaveLength(before);

      const named = yield* pi.king.reply(id, "by name", {
        encrypt: false,
        to: "peer",
      });

      expect(named.to).toBe("peer");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live(
  "a message dated in the future never makes later mail lose its id",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const relayed = yield* relaying(box);
      const future = tid((yield* Clock.currentTimeMillis) + 86_400_000, 1);
      yield* box.add("other", {}, "sent", future);

      yield* Effect.forEach(Array.from({ length: HISTORY }), () =>
        box.add("peer")
      );

      const last = yield* box.add("peer");
      yield* eventually("every message", () => relayed.length === HISTORY + 2);
      expect(relayed[0]?.[1]).not.toBe(future);
      expect(relayed.at(-1)?.[1]).toBe(last);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

const saved = (index: number) => ({
  answered: false,
  ask: false,
  did: "did:key:first",
  from: "first",
  id: idAt(index),
  preview: "",
});

it.effect.prop(
  "a full reply list saved by an older release may have dropped any id up to its highest, wherever that one sits, except one dated in the future; forwarded mail only if this name gets any; a shorter list has dropped nothing",
  {
    closed: Schema.Int.check(Schema.isBetween({ maximum: 203, minimum: 197 })),
    forwards: Schema.Boolean,
    highest: Schema.Literals(["first", "last"]),
    relayed: Schema.Boolean,
  },
  ({ closed, forwards, highest, relayed }) =>
    Effect.gen(function* prove() {
      const now = 1_800_000_000_000;
      yield* TestClock.setTime(now);
      const threads = yield* Threads;

      const entries = Array.from({ length: closed - 1 }, (_, index) => ({
        ...saved(index + 1),
        ...(relayed && index === 1
          ? { relay: { did: "did:key:desk", encrypted: false, name: "desk" } }
          : undefined),
      }));

      yield* threads.restore(
        [
          ...(highest === "first" ? entries.toReversed() : entries),
          { ...saved(0), id: tid(now + 86_400_000, 1) },
        ],
        forwards
      );

      const full = closed >= HISTORY;
      expect((yield* threads.dropped(idAt(closed - 1))).direct).toBe(full);
      expect((yield* threads.dropped(idAt(closed))).direct).toBe(false);
      expect((yield* threads.dropped(idAt(0))).forwarded).toBe(
        full && (forwards || relayed)
      );
    }).pipe(Effect.provide(threadsLayer))
);

it.effect.prop(
  "how far the reply list has dropped is saved with it, for direct and forwarded mail apart, even after an old message was listed again",
  { forwarded: Schema.Boolean, relisted: Schema.Boolean },
  ({ forwarded, relisted }) =>
    Effect.gen(function* prove() {
      yield* TestClock.setTime(1_800_000_000_000);
      const threads = yield* Threads;

      const keep = (index: number) =>
        threads.remember({
          body: "",
          cc: false,
          did: "did:key:first",
          from: "first",
          id: idAt(index),
          kind: "message",
          label: Option.none(),
          replyTo: Option.none(),
          summary: Option.none(),
          verified: true,
          ...(forwarded
            ? { relay: { did: "did:key:desk", encrypted: false, name: "desk" } }
            : undefined),
        });

      yield* Effect.forEach(
        Array.from({ length: HISTORY + 3 }, (_, index) => index),
        keep
      );

      if (relisted) {
        yield* keep(0);
      }

      yield* threads.restore(yield* threads.snapshot);

      const last = relisted ? 3 : 2;
      const none = { direct: false, forwarded: false };
      const passed = { direct: !forwarded, forwarded };
      expect(yield* threads.dropped(idAt(last))).toEqual(passed);
      expect(yield* threads.dropped(idAt(last + 1))).toEqual(none);
      expect(yield* threads.matching(idAt(last))).toEqual([]);
      expect(yield* threads.matching(idAt(0))).toHaveLength(relisted ? 1 : 0);
    }).pipe(Effect.provide(threadsLayer))
);

it.effect.prop(
  "messages with one id that arrive at the same moment never share an id, whichever is saved first",
  { order: Schema.Literals(["same", "other"]) },
  ({ order }) =>
    Effect.gen(function* prove() {
      yield* TestClock.setTime(1_800_000_000_000);
      const threads = yield* Threads;
      const first = yield* threads.claim(idAt(1), "did:key:first");
      const second = yield* threads.claim(idAt(1), "did:key:second");
      expect(first).toEqual({ id: idAt(1) });
      expect(second).toEqual({
        id: localId(idAt(1), "did:key:second"),
        sharedId: idAt(1),
      });

      const mails = [
        { ...first, did: "did:key:first", from: "first" },
        { ...second, did: "did:key:second", from: "second" },
      ];

      for (const mail of order === "same" ? mails : mails.toReversed()) {
        yield* threads.remember({
          ...mail,
          body: "",
          cc: false,
          kind: "message",
          label: Option.none(),
          replyTo: Option.none(),
          summary: Option.none(),
          verified: true,
        });
      }

      expect(
        (yield* threads.matching(idAt(1))).map(({ from }) => from).toSorted()
      ).toEqual(["first", "second"]);

      for (const mail of mails) {
        expect(
          (yield* threads.matching(localId(idAt(1), mail.did))).map(
            ({ from }) => from
          )
        ).toEqual([mail.from]);
      }
    }).pipe(Effect.provide(threadsLayer))
);

const Did = Schema.TemplateLiteral([
  "did:",
  Schema.Literals(["key", "web"]),
  ":",
  Schema.Literals(["a", "a.b", "b"]),
]);

const Sent = Schema.Struct({
  did: Did,
  index: Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: 0 })),
  own: Schema.Boolean,
});

it.prop(
  "nobody can send mail whose id is another message's own id, and an own id finds only its sender's message",
  { mails: Schema.Array(Sent), wanted: Sent },
  ({ mails, wanted }) => {
    const id = idAt(wanted.index);
    const ref = localId(id, wanted.did);
    expect(isMessageId(ref)).toBe(false);
    expect(refParts(ref)).toEqual({ did: wanted.did, id });

    const listed = mails.map(({ did, index, own }) =>
      own
        ? { did, id: localId(idAt(index), did), sharedId: idAt(index) }
        : { did, id: idAt(index) }
    );

    const same = listed.filter(
      (mail) => mail.did === wanted.did && realId(mail) === id
    );

    expect(oneEach(listed, ref, (mail) => mail)).toEqual(same.slice(0, 1));
    expect(oneEach(listed, id, (mail) => mail).map(({ did }) => did)).toEqual([
      ...new Set(
        listed.flatMap((mail) => (realId(mail) === id ? [mail.did] : []))
      ),
    ]);
  }
);
