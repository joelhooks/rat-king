import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { tid } from "@rat-king/mailbox-client";
import { AskFailed, Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import {
  ThreadJournal,
  Threads,
  threadsLayer,
} from "@rat-king/ratking-client/threads";
import { Effect, Layer, Match, Option, Queue, Schema, Struct } from "effect";
import { expect } from "vitest";

import { runAction } from "../src/tool.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import { runModel, startReader } from "./successor-fixture.ts";
import { eventually, within } from "./watched-clock.ts";

const KEPT = 200;

const LISTED_AT_ONCE = 21;

const idAt = (index: number) => tid(1_700_000_000_000 + index, 1);

const mail = (index: number, ask: boolean) => ({
  body: "mail",
  cc: false,
  did: "did:web:peer.example.invalid",
  from: "peer",
  id: idAt(index),
  kind: ask ? ("ask" as const) : ("message" as const),
  label: Option.none<string>(),
  replyTo: Option.none<string>(),
  summary: Option.none<string>(),
  verified: true,
});

const Saved = Schema.fromJsonString(ThreadJournal);

const Count = Schema.Int.check(Schema.isBetween({ maximum: 230, minimum: 1 }));

const Ahead = Schema.Literals([20, 0, -300, -700]);

const Step = Schema.Union([
  Schema.TaggedStruct("arrive", { ask: Schema.Boolean, count: Count }),
  Schema.TaggedStruct("look", {
    ahead: Ahead,
    ask: Schema.Boolean,
    count: Count,
  }),
  Schema.TaggedStruct("answer", { back: Count }),
  Schema.TaggedStruct("restart", {}),
]);

interface Memory {
  readonly arrived: { answered: boolean; ask: boolean; id: string }[];
  next: number;
}

it.effect.prop(
  "looking letters up never pushes a delivered letter out of the reply list, never reopens or adds an open question, and survives a restart",
  [Schema.Array(Step).check(Schema.isMaxLength(12))],
  ([steps]) =>
    Effect.gen(function* prove() {
      const threads = yield* Threads;
      const memory: Memory = { arrived: [], next: 1000 };

      yield* runModel(steps, memory, (model, step) =>
        Effect.gen(function* act() {
          yield* Match.valueTags(step, {
            answer: ({ back }) => {
              const letter = model.arrived.at(-back);

              if (letter === undefined) {
                return Effect.void;
              }

              letter.answered = true;

              return threads.answer(letter.id);
            },
            arrive: ({ ask, count }) =>
              Effect.forEach(
                Array.from({ length: count }),
                () => {
                  const index = model.next;
                  model.next += 1;
                  model.arrived.push({ answered: false, ask, id: idAt(index) });

                  return threads.remember(mail(index, ask));
                },
                { discard: true }
              ),
            look: ({ ahead, ask, count }) =>
              Effect.forEach(
                Array.from(
                  { length: count },
                  (_, place) => model.next + ahead - place
                ),
                (index) => {
                  const known = model.arrived.find(
                    ({ id }) => id === idAt(index)
                  );

                  return threads.remember(
                    mail(index, known?.ask ?? ask),
                    "looked"
                  );
                },
                { discard: true }
              ),
            restart: () =>
              threads.snapshot.pipe(
                Effect.flatMap(Schema.encodeEffect(Saved)),
                Effect.flatMap(Schema.decodeEffect(Saved)),
                Effect.flatMap((entries) => threads.restore(entries))
              ),
          });

          const open = model.arrived.filter(
            ({ answered, ask }) => ask && !answered
          );

          expect(
            (yield* threads.pending).map(({ id }) => id).toSorted()
          ).toEqual(open.map(({ id }) => id).toSorted());

          for (const { id } of model.arrived.slice(-KEPT)) {
            expect(yield* threads.matching(id)).toHaveLength(1);
          }

          const saved = yield* threads.snapshot;

          expect(
            saved.filter(({ looked }) => looked === true).length
          ).toBeLessThanOrEqual(KEPT);
        })
      );
    }).pipe(Effect.provide(threadsLayer)),
  { arbitrary: { runs: 300 }, timeout: 60_000 }
);

const facts = (session: string) => ({
  alive: () => false,
  env: Option.some("tester"),
  pane: Option.none(),
  pid: 1,
  session,
});

it.live(
  "in a mailbox with more letters than one search reads, Pi reads a letter it was just shown, and a search for an unknown letter leaves every shown letter answerable and nothing acknowledged",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox({}, undefined, LISTED_AT_ONCE);
      const pi = yield* startReader(box.layer, facts("look-up"));
      yield* within("the reader to go live", pi.live);

      yield* Effect.forEach(
        Array.from({ length: LISTED_AT_ONCE * 10 }),
        () => box.add("peer"),
        { discard: true }
      );

      const fresh = yield* box.add("other", { body: "fresh news" });

      const shown = yield* within(
        "every letter to be shown",
        Effect.forEach(Array.from({ length: LISTED_AT_ONCE * 10 + 1 }), () =>
          Queue.take(pi.deliveries)
        )
      );

      expect(shown.at(-1)?.inbound.id).toBe(fresh);
      yield* Effect.all(shown.slice(0, -1).map(({ ack }) => ack));
      yield* eventually(
        "the older letters to be acknowledged",
        () => box.acked.length === LISTED_AT_ONCE * 10
      );

      const read = (id: string) =>
        runAction("ratking", 1000, { action: "read", id }).pipe(
          Effect.map(({ text }) => text),
          Effect.provideContext(pi.context)
        );

      const missing = yield* read(tid(1_700_000_000_000, 9));
      expect(missing).toContain("No message");
      const sent = yield* pi.king.reply(fresh, "got it");
      expect(sent.to).toBe("other");
      expect(yield* read(fresh)).toBe("fresh news");
      expect(box.acked).not.toContain(fresh);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  110_000
);

const UNCLEAR = "doesn't clearly belong to one message";

const UNVERIFIED = "could not be verified";

const cases = {
  "a shortened id": {
    code: "NoSuchMessage",
    read: "read needs the full id",
    refused: "reply needs the full id",
    waiting: 1,
  },
  "bad signature": {
    code: false,
    read: UNVERIFIED,
    refused: UNVERIFIED,
    waiting: 0,
  },
  "mailbox down": {
    code: false,
    read: "",
    refused: "Could not ask the mailbox",
    waiting: 1,
  },
  "not in the mailbox": {
    code: "NoSuchMessage",
    read: "No message",
    refused: "is not in this mailbox",
    waiting: 0,
  },
  "one genuine and one forged": {
    code: "AmbiguousId",
    read: "mail",
    refused: UNCLEAR,
    waiting: 1,
  },
  "one genuine and one from an unknown sender": {
    code: "AmbiguousId",
    read: "mail",
    refused: UNCLEAR,
    waiting: 1,
  },
  "one sender": { code: false, read: "mail", refused: undefined, waiting: 1 },
  "one sender, but Pi showed that id as someone else's": {
    code: "AmbiguousId",
    read: "mail",
    refused: UNCLEAR,
    waiting: 1,
  },
  "two senders": {
    code: "AmbiguousId",
    read: UNCLEAR,
    refused: UNCLEAR,
    waiting: 2,
  },
  "unknown sender": {
    code: false,
    read: UNVERIFIED,
    refused: UNVERIFIED,
    waiting: 0,
  },
} as const;

const kinds = Struct.keys(cases);

it.live.each(kinds)(
  "a letter Pi doesn't remember is answered only when the mailbox holds exactly one genuine letter with that id and Pi never showed the id as someone else's; otherwise the refusal gives the true reason; looking opens no question and acknowledges nothing (%s)",
  (kind) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const wanted = cases[kind];

      const id = yield* Match.value(kind).pipe(
        Match.when("not in the mailbox", () =>
          Effect.succeed(tid(1_700_000_000_000, 9))
        ),
        Match.when("unknown sender", () => box.add("stranger")),
        Match.orElse(() => box.add("peer", { kind: "ask" }))
      );

      if (kind === "two senders" || kind === "one genuine and one forged") {
        yield* box.add("other", { kind: "ask" }, "sent", id);
      }

      if (kind === "one genuine and one from an unknown sender") {
        yield* box.add("stranger", {}, "sent", id);
      }

      if (kind === "bad signature") {
        yield* box.spoil("peer", id);
      }

      if (kind === "one genuine and one forged") {
        yield* box.spoil("other", id);
      }

      box.outage(kind === "mailbox down");

      const context = yield* Layer.build(box.layer);

      const { inbox, king } = yield* Effect.all({
        inbox: Inbox,
        king: RatKing,
      }).pipe(Effect.provideContext(context));

      yield* king
        .run(
          {
            ...facts("look-up"),
            reads: false,
            shownBy: (asked) =>
              Effect.succeed(
                asked === id &&
                  kind === "one sender, but Pi showed that id as someone else's"
                  ? { name: "other" }
                  : undefined
              ),
          },
          () => Effect.void
        )
        .pipe(Effect.provideContext(context));

      const ref = kind === "a shortened id" ? id.slice(0, 10) : id;

      const answer = yield* king
        .reply(ref, "hello", { encrypt: false })
        .pipe(Effect.result);

      if (wanted.refused === undefined) {
        expect(answer).toMatchObject({ success: { to: "peer" } });
        expect(box.sent.map(({ aad }) => aad.recipientDid)).toEqual([
          box.people.peer.did,
        ]);
      } else {
        const failure = yield* Effect.fromResult(answer).pipe(Effect.flip);

        expect(failure.reason).toContain(wanted.refused);
        expect(failure.reason).not.toContain("reader started");
        expect(box.sent).toHaveLength(0);
        expect(Schema.is(AskFailed)(failure) && failure.code).toBe(wanted.code);
      }

      const read = yield* runAction("ratking", 1000, {
        action: "read",
        id: ref,
      }).pipe(Effect.provideContext(context));

      expect(read.text).toContain(wanted.read);
      expect(read.isError).toBe(wanted.read !== "mail");
      expect(box.acked).toEqual([]);
      expect(box.delivered()).toEqual([]);
      expect(yield* king.pending).toEqual([]);

      box.outage(false);
      expect((yield* inbox.peek()).messages.map(({ state }) => state)).toEqual(
        Array.from({ length: wanted.waiting }, () => "accepted")
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live(
  "once Pi has forgotten a forwarded letter, a reply to its id never goes to a stranger whose unread letter reuses that id",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox({
        relays: [
          { fallbackMinutes: 10, mode: "front", name: "other", to: "tester" },
        ],
      });

      const pi = yield* startReader(box.layer, facts("look-up"));
      yield* within("the reader to go live", pi.live);

      const forwarded = tid(1_700_000_000_000, 1);

      yield* box.add(
        "other",
        {},
        "sent",
        undefined,
        JSON.stringify({
          $type: "sh.mschf.ratking.relay#message",
          body: "forwarded",
          cc: false,
          did: box.people.newcomer.did,
          encrypted: false,
          from: "third",
          id: forwarded,
          kind: "message",
          label: null,
          replyTo: null,
          summary: null,
          verified: true,
        })
      );

      const first = yield* within("the letter", Queue.take(pi.deliveries));
      expect(first.inbound.id).toBe(forwarded);
      yield* first.ack;

      for (let count = 0; count <= KEPT; count += 1) {
        yield* box.add("peer");
        const { ack } = yield* within("a letter", Queue.take(pi.deliveries));
        yield* ack;
      }

      yield* box.add("peer", {}, "held", forwarded);

      const refused = yield* pi.king
        .reply(forwarded, "hello")
        .pipe(Effect.flip);

      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  110_000
);

it.live(
  "a reply to the id of Pi's own question never goes to a stranger whose unread letter reuses that id",
  () =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const pi = yield* startReader(box.layer, facts("look-up"));
      yield* within("the reader to go live", pi.live);

      const { delivered } = yield* pi.king.ask("peer", "question", undefined, {
        wait: false,
      });

      yield* box.add("other", {}, "held", delivered.id);

      const refused = yield* pi.king
        .reply(delivered.id, "more")
        .pipe(Effect.flip);

      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(1);
      expect(yield* Queue.size(pi.deliveries)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);
