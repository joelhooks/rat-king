import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { tid } from "@rat-king/mailbox-client";
import { AskFailed } from "@rat-king/ratking-client/ratking";
import { localId, refParts } from "@rat-king/ratking-client/shared-id";
import type { ShownAs, ShownBy } from "@rat-king/ratking-client/shared-id";
import { Deferred, Effect, Option, Queue, Schema } from "effect";
import { expect } from "vitest";

import { ackMailbox } from "./failed-ack-fixture.ts";
import { savedPlace, startReader } from "./successor-fixture.ts";
import { within } from "./watched-clock.ts";

it.live.prop(
  "when Pi has already shown an id as one person's letter, a reply to that bare id never goes to somebody else whose letter arrived under it; a name or the letter's own id still reaches the right person, and once both letters are here only one of their two senders can be named",
  {
    acknowledged: Schema.Boolean,
    kind: Schema.Literals(["ask", "message"]),
    restart: Schema.Boolean,
    shownFor: Schema.Literals(["other", "peer"]),
  },
  ({ acknowledged, kind, restart, shownFor }) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();

      const open = (session: string) =>
        startReader(box.layer, {
          alive: () => false,
          env: Option.some("tester"),
          pane: Option.none(),
          pid: 1,
          session,
          shownBy: (asked) =>
            Effect.succeed(
              refParts(asked).did === undefined ? { name: shownFor } : undefined
            ),
        }).pipe(
          Effect.tap(({ live }) => within("the reader to go live", live))
        );

      let pi = yield* open("one");
      const id = yield* box.add("peer", { kind });

      const { ack, inbound } = yield* within(
        "the letter",
        Queue.take(pi.deliveries)
      );

      const own = shownFor === "peer" ? id : localId(id, box.people.peer.did);
      expect(inbound.id).toBe(own);

      if (acknowledged) {
        yield* ack;
      }

      if (restart) {
        yield* savedPlace(box.state, 1);
        yield* pi.stop;
        pi = yield* open("two");
      }

      const recipients = () => box.sent.map(({ aad }) => aad.recipientDid);
      const bare = yield* pi.king.reply(id, "bare").pipe(Effect.result);

      if (shownFor === "peer") {
        expect(bare).toMatchObject({ success: { to: "peer" } });
        expect(recipients()).toEqual([box.people.peer.did]);

        return;
      }

      const refused = yield* Effect.fromResult(bare).pipe(Effect.flip);
      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(refused.reason).toContain(own);
      yield* pi.king
        .reply(id, "to somebody who never used it", { to: "newcomer" })
        .pipe(Effect.flip);
      expect(recipients()).toEqual([]);

      yield* pi.king.reply(id, "by name", { to: "peer" });
      yield* pi.king.reply(own, "by its own id");
      yield* pi.king.reply(id, "to the one Pi showed", { to: "other" });
      expect(recipients()).toEqual([
        box.people.peer.did,
        box.people.peer.did,
        box.people.other.did,
      ]);

      yield* box.add("other", { kind }, "sent", id);

      const later = yield* within("their letter", Queue.take(pi.deliveries));
      expect(later.inbound.id).toBe(id);

      for (const to of [undefined, "newcomer"]) {
        const unclear = yield* pi.king
          .reply(id, "to whom?", { to })
          .pipe(Effect.flip);

        expect(Schema.is(AskFailed)(unclear) && unclear.code).toBe(
          "AmbiguousId"
        );
      }

      expect(recipients()).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 60_000 }
);

const KEPT = 200;

const reading = (
  box: Effect.Success<ReturnType<typeof ackMailbox>>,
  shownBy: ShownBy
) =>
  Effect.gen(function* read() {
    const pi = yield* startReader(box.layer, {
      alive: () => false,
      env: Option.some("tester"),
      pane: Option.none(),
      pid: 1,
      session: "bare-id",
      shownBy,
    });

    yield* within("the reader to go live", pi.live);

    const show = within("a letter", Queue.take(pi.deliveries)).pipe(
      Effect.tap(({ ack }) => ack),
      Effect.map(({ inbound }) => inbound.id)
    );

    return { king: pi.king, show };
  });

it.live.each([1, 2])(
  "when Pi has forgotten the letter it showed under an id and somebody else's letter arrives under it, a refused reply names every sender, a name is only accepted if Pi or the mailbox knows that person used the id, and a silent mailbox is reported (strangers: %s)",
  (strangers) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const shown = new Map<string, ShownAs>();

      const { king, show } = yield* reading(box, (id) =>
        Effect.sync(() => shown.get(id))
      );

      const id = yield* box.add("peer");
      expect(yield* show).toBe(id);
      shown.set(id, { did: box.people.peer.did, name: "peer" });

      for (let count = 0; count <= KEPT; count += 1) {
        yield* box.add("peer");
        yield* show;
      }

      yield* box.add("other", {}, "sent", id);
      const theirs = localId(id, box.people.other.did);
      expect(yield* show).toBe(theirs);
      shown.set(theirs, { did: box.people.other.did, name: "other" });

      const wrong = strangers === 1 ? "newcomer" : "nobody";
      const named = [localId(id, box.people.peer.did), theirs];

      if (strangers === 2) {
        const second = localId(id, box.people.newcomer.did);

        yield* box.add("newcomer", {}, "sent", id);
        expect(yield* show).toBe(second);
        named.push(second);
      }

      for (const down of [true, false]) {
        box.outage(down);

        const unnamed = yield* king.reply(id, "to whom?").pipe(Effect.flip);

        for (const part of down ? ["Could not check who else used"] : named) {
          expect(unnamed.reason).toContain(part);
        }

        yield* king
          .reply(id, "to somebody who never used it", { to: wrong })
          .pipe(Effect.flip);

        expect(box.sent).toHaveLength(down ? 0 : 2);

        yield* king.reply(id, "to the first", { to: "peer" });
        yield* king.reply(id, "to the second", { to: "other" });
      }

      expect(box.sent.map(({ aad }) => aad.recipientDid)).toEqual([
        box.people.peer.did,
        box.people.other.did,
        box.people.peer.did,
        box.people.other.did,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  110_000
);

it.live.each(["arrives", "waits unread"] as const)(
  "a forwarded letter that leaves Pi's reply list while the mailbox is being asked never hands its reply to a stranger whose letter has the same id (the stranger's letter %s)",
  (theirs) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox({
        relays: [
          { fallbackMinutes: 10, mode: "front", name: "other", to: "tester" },
        ],
      });

      const { king, show } = yield* reading(box, () => Effect.undefined);
      const id = tid(1_700_000_000_000, 1);
      yield* box.add("peer");
      yield* show;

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
          id,
          kind: "message",
          label: null,
          replyTo: null,
          summary: null,
          verified: true,
        })
      );
      expect(yield* show).toBe(id);

      for (let count = 1; count < KEPT; count += 1) {
        yield* box.add("peer");
        yield* show;
      }

      const asked = yield* Deferred.make<boolean>();

      box.slowPages(
        Effect.gen(function* meanwhile() {
          box.slowPages(Effect.void);

          if (theirs === "arrives") {
            yield* box.add("peer", {}, "sent", id);
            expect(yield* show).toBe(localId(id, box.people.peer.did));
          } else {
            yield* box.add("peer");
            yield* show;
            yield* box.add("peer", {}, "held", id);
          }

          yield* Deferred.succeed(asked, true);
        }).pipe(Effect.scoped, Effect.orDie)
      );

      const refused = yield* king.reply(id, "hello").pipe(Effect.flip);
      expect(yield* Deferred.isDone(asked)).toBe(true);
      expect(Schema.is(AskFailed)(refused) && refused.code).toBe("AmbiguousId");
      expect(box.sent).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  110_000
);
