import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxClientError } from "@rat-king/mailbox-client";
import {
  QUARANTINE_LIMIT,
  QuarantineRecord,
} from "@rat-king/ratking-client/quarantine";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import {
  LOOKUP_RETRIES,
  PATIENT_SENDERS,
  setUnopenedAside,
} from "@rat-king/ratking-client/unopened";
import {
  Arbitrary,
  Clock,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { sealed } from "../../envelope/test/helpers.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import { eventually } from "./watched-clock.ts";

const Reader = Schema.Literals(["mcp", "t3-relay"]);

const Letter = Schema.Literals([
  "damaged",
  "forged",
  "forged-newcomer",
  "good",
  "newcomer",
  "stranger",
]);

const PATIENCE_MS = 331_000;

const LEASE_MS = 300_000;

type Box = Effect.Success<ReturnType<typeof ackMailbox>>;

const post = (box: Box, letter: typeof Letter.Type) =>
  Effect.gen(function* postLetter() {
    if (letter === "good" || letter === "newcomer" || letter === "stranger") {
      return yield* box.add(letter === "good" ? "peer" : letter);
    }

    const from = letter === "forged-newcomer" ? "newcomer" : "other";

    const id = yield* box.add(
      from,
      {},
      "sent",
      undefined,
      undefined,
      letter === "damaged"
    );

    box.spoil(from, id);

    return id;
  });

const following = Effect.fn("Test.following")(function* following(
  box: Box,
  reader: typeof Reader.Type,
  from?: { readonly afterSeq: number }
) {
  const clock = yield* Clock.Clock;

  const context = yield* Layer.build(
    box.layer.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock)))
  );

  const king = yield* RatKing.pipe(Effect.provideContext(context));

  yield* king
    .run(
      {
        alive: () => false,
        env: Option.some("tester"),
        pane: Option.none(),
        pid: 1,
        reads: false,
        session: "unopened",
      },
      () => Effect.void
    )
    .pipe(Effect.provideContext(context));

  const inbox = yield* Inbox.pipe(Effect.provideContext(context));
  const shown: (readonly [string, boolean])[] = [];
  const acks: Effect.Effect<void>[] = [];
  let highest = from?.afterSeq ?? 0;
  let starts = 0;

  const options = {
    ready: Effect.void,
    retrying: Effect.void,
    session: "unopened",
  };

  yield* Effect.suspend(() => {
    starts += 1;

    return inbox.follow(
      ({ received, seq }, ack) =>
        Effect.sync(() => {
          shown.push([received.id.split("@")[0] ?? "", received.verified]);
          acks.push(Effect.orDie(ack));
          highest = Math.max(highest, seq ?? 0);
        }),
      reader === "t3-relay"
        ? { ...options, afterSeq: highest, reader }
        : options
    );
  }).pipe(
    Effect.ignore,
    Effect.andThen(Effect.sleep("2 seconds")),
    Effect.forever,
    Effect.provideContext(context),
    Effect.forkScoped
  );

  return {
    ackAll: Effect.suspend(() => Effect.all(acks.splice(0), { discard: true })),
    highest: () => highest,
    shown,
    starts: () => starts,
  };
});

const records = Effect.fn("Test.records")(function* records(state: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(state, "quarantine", "tester");

  const files = yield* fs
    .readDirectory(dir)
    .pipe(Effect.orElseSucceed((): string[] => []));

  const found = yield* Effect.forEach(
    files,
    (file) =>
      fs
        .readFileString(path.join(dir, file))
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(QuarantineRecord))
          )
        ),
    { concurrency: 1 }
  );

  return found.toSorted((left, right) => left.seq - right.seq);
});

const passFrom = (deskDid: string, worker: string) => {
  const run = `worker:${"a".repeat(32)}`;

  return {
    desk: "desk",
    deskDid,
    pass: {
      record: {
        $type: "sh.ratking.pass",
        desk: "desk",
        deskDid,
        exp: 600,
        iat: 0,
        nonce: "invented",
        run,
        scope: ["rk.send.plain"],
        v: 1,
        worker,
      },
      signature: "A".repeat(86),
    },
    run,
    worker,
  };
};

const settle = TestClock.withLive(Effect.sleep("5 millis"));

const advance = Effect.fn("Test.advance")(function* advance(
  millis: number,
  done: () => boolean = () => false
) {
  for (let passed = 0; passed < millis && !done(); passed += 1000) {
    yield* TestClock.adjust(1000);
    yield* settle;
  }
});

it.live.prop(
  "whatever mix of readable, damaged, forged and unknown-sender letters arrives, both readers show every readable one in order without starting again, and each other letter is either shown as unverified by the relay or set aside, even when the record of it can't be written",
  [
    Reader,
    Schema.Boolean,
    Arbitrary.schema(
      Schema.Array(Letter).check(Schema.isMinLength(1), Schema.isMaxLength(8))
    ),
  ],
  ([reader, writable, letters]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();

      if (!writable) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(box.state, "quarantine"), "");
      }

      const { shown, starts } = yield* following(box, reader);

      const ids = yield* Effect.forEach(
        letters,
        (letter) => post(box, letter),
        { concurrency: 1 }
      );

      const last = yield* post(box, "good");

      yield* eventually("the last letter", () =>
        shown.some(([id]) => id === last)
      );

      const fate = letters.map((letter, index) => {
        if (letter === "good" || letter === "newcomer") {
          return "shown";
        }

        return reader === "t3-relay" && letter !== "damaged"
          ? "unverified"
          : `recorded ${index + 1}`;
      });

      expect(shown).toEqual([
        ...ids.flatMap((id, index) =>
          fate[index]?.startsWith("recorded") === true
            ? []
            : [[id, fate[index] === "shown"]]
        ),
        [last, true],
      ]);
      expect(
        (yield* records(box.state)).map(
          ({ messageId, seq }) => `${messageId} ${seq}`
        )
      ).toEqual(
        ids.flatMap((id, index) =>
          writable && fate[index] === `recorded ${index + 1}`
            ? [`${id} ${index + 1}`]
            : []
        )
      );
      expect(starts()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 120_000 }
);

it.live.prop(
  "a long run of damaged letters neither restarts a reader nor holds up the next letter, and only the newest records stay",
  [Reader],
  ([reader]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const damaged = QUARANTINE_LIMIT + 50;

      yield* Effect.forEach(
        Array.from({ length: damaged }),
        () => post(box, "damaged"),
        { discard: true }
      );

      const last = yield* post(box, "good");
      const { shown, starts } = yield* following(box, reader);

      yield* eventually("the letter behind them", () => shown.length > 0);

      const kept = yield* records(box.state);
      expect(shown).toEqual([[last, true]]);
      expect(starts()).toBe(1);
      expect(kept.map(({ seq }) => seq)).toEqual(
        Array.from(
          { length: QUARANTINE_LIMIT },
          (_, index) => damaged - QUARANTINE_LIMIT + index + 1
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 120_000 }
);

it.effect.prop(
  "a letter whose sender can't be looked up for a while is shown once the lookup answers; if it never does, the reader records it, goes on without starting again and doesn't wait for that sender twice",
  {
    answer: Schema.Literals(["down", "forbidden"]),
    failures: Schema.Int.check(
      Schema.isBetween({ maximum: LOOKUP_RETRIES, minimum: 1 })
    ),
    reader: Reader,
    recovers: Schema.Boolean,
  },
  ({ answer, failures, reader, recovers }) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      let lookups = 0;

      box.lookup(() => {
        lookups += 1;

        return recovers && lookups > failures ? "found" : answer;
      });

      const { shown, starts } = yield* following(box, reader);
      const first = yield* box.add("newcomer");
      const second = yield* box.add("newcomer");
      const last = yield* box.add("peer");

      yield* advance(4 * PATIENCE_MS, () => shown.some(([id]) => id === last));

      expect(shown).toEqual(
        (recovers ? [first, second, last] : [last]).map((id) => [id, true])
      );
      expect((yield* records(box.state)).map(({ seq }) => seq)).toEqual(
        recovers ? [] : [1, 2]
      );
      expect(lookups).toBe(recovers ? failures + 1 : LOOKUP_RETRIES + 2);
      expect(starts()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 120_000 }
);

it.effect.prop(
  "a letter set aside because its sender couldn't be looked up is shown exactly once after the next start, whatever was handled behind it, and a letter that can't be read at all is never offered again",
  [
    Reader,
    Schema.Boolean,
    Schema.Literals(["down", "forbidden"]),
    Arbitrary.schema(
      Schema.Array(
        Schema.Literals(["damaged", "good", "newcomer", "stranger"])
      ).check(Schema.isMaxLength(5))
    ),
  ],
  ([reader, acked, answer, others]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const letters = ["newcomer" as const, ...others, "good" as const];
      box.lookup(() => answer);

      const before = yield* Effect.gen(function* firstStart() {
        const { ackAll, highest, shown, starts } = yield* following(
          box,
          reader
        );

        const ids = yield* Effect.forEach(
          letters,
          (letter) => post(box, letter),
          { concurrency: 1 }
        );

        yield* advance(4 * PATIENCE_MS, () =>
          shown.some(([id]) => id === ids.at(-1))
        );

        if (acked) {
          yield* ackAll;
        }

        expect(starts()).toBe(1);

        return { highest: highest(), ids, shown };
      }).pipe(Effect.scoped);

      const idsOf = (...kinds: (typeof Letter.Type)[]) =>
        before.ids.filter((_, index) =>
          kinds.includes(letters[index] ?? "good")
        );

      const newcomers: readonly string[] = idsOf("newcomer");

      const unreadable: readonly string[] =
        reader === "t3-relay" ? idsOf("damaged") : idsOf("damaged", "stranger");

      expect(before.shown.map(([id]) => id)).toEqual(
        before.ids.filter(
          (id) => !newcomers.includes(id) && !unreadable.includes(id)
        )
      );

      box.lookup(() => "found");
      yield* box.redeliver;
      const last = yield* box.add("peer");

      const { shown } = yield* following(box, reader, {
        afterSeq: before.highest,
      });

      yield* advance(PATIENCE_MS, () => shown.some(([id]) => id === last));

      expect(shown.filter(([id]) => newcomers.includes(id))).toEqual(
        newcomers.map((id) => [id, true])
      );
      expect(shown.filter(([id]) => unreadable.includes(id))).toEqual([]);
      expect(
        box
          .delivered()
          .filter((key) => unreadable.some((id) => key.endsWith(` ${id}`)))
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 16 }, timeout: 180_000 }
);

it.effect.prop(
  "when the mailbox refuses to mark such a letter, the reader starts again and keeps it for later instead of passing it",
  { answer: Schema.Literals(["down", "forbidden"]), reader: Reader },
  ({ answer, reader }) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      box.lookup(() => answer);

      const { shown, starts } = yield* following(box, reader);
      const letter = yield* box.add("newcomer");
      box.refuseDeliveries((id) => id === letter);
      const last = yield* box.add("peer");

      yield* advance(2 * PATIENCE_MS, () => starts() > 1);
      expect(starts()).toBeGreaterThan(1);
      expect(shown).toEqual([]);
      expect(yield* records(box.state)).toEqual([]);

      box.lookup(() => "found");
      box.refuseDeliveries(() => false);
      yield* advance(PATIENCE_MS, () => shown.length > 1);
      expect(shown).toEqual([
        [letter, true],
        [last, true],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 120_000 }
);

it.effect.prop(
  "when the whole mailbox stops answering, however long that lasts, no letter is recorded as unreadable, and it is shown after the mailbox is back",
  {
    outageMs: Schema.Int.check(
      Schema.isBetween({ maximum: 2 * LEASE_MS, minimum: LEASE_MS - 30_000 })
    ),
    reader: Reader,
    sinceLease: Schema.Int.check(
      Schema.isBetween({ maximum: LEASE_MS / 2 - 1000, minimum: 0 })
    ),
  },
  ({ outageMs, reader, sinceLease }) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const { shown, starts } = yield* following(box, reader);

      yield* advance(sinceLease);

      const letter = yield* box.add("newcomer");

      box.lookup(() => "down");
      box.outage(true);
      yield* advance(outageMs);
      expect(yield* records(box.state)).toEqual([]);

      box.lookup(() => "found");
      box.outage(false);
      yield* advance(LEASE_MS, () => shown.length > 0);

      expect(shown).toEqual([[letter, true]]);
      expect(yield* records(box.state)).toEqual([]);
      expect(starts()).toBeLessThan(10);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 120_000 }
);

it.effect.prop(
  "however many senders can't be looked up, letters wait only for the first few of them, a sender the mailbox answers about never causes a wait, for mail sent with a pass the desk behind it is looked up, and exactly the letters without an answer are marked to come back",
  [
    Arbitrary.schema(
      Schema.Array(
        Schema.Struct({
          answer: Schema.Literals(["conflict", "found", "missing"]),
          down: Schema.Boolean,
          pass: Schema.Boolean,
          sender: Schema.Int.check(
            Schema.isBetween({ maximum: 20, minimum: 0 })
          ),
        })
      ).check(Schema.isMinLength(12), Schema.isMaxLength(30))
    ),
  ],
  ([steps]) =>
    Effect.gen(function* prove() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sample = yield* sealed();
      const asked = new Set<string>();
      let lookups = 0;
      let marked = 0;

      const mark = Effect.sync(() => {
        marked += 1;
      });

      let answer: "down" | (typeof steps)[number]["answer"] = "found";

      const refusals = {
        conflict: { error: "InvalidPeerDocument", reason: "conflict" },
        down: { error: "MailboxUnavailable", reason: "down", status: 503 },
        missing: { error: "NotRegistered", reason: "missing", status: 404 },
      };

      const setAside = setUnopenedAside({
        dir,
        name: "tester",
        recovery: {
          open: () =>
            Effect.succeed({
              body: "mail",
              senderDid: sample.envelope.aad.senderDid,
              tid: sample.envelope.aad.messageId,
              verified: true as const,
            }),
          refresh: (did) =>
            Effect.suspend(() => {
              asked.add(did);
              lookups += 1;

              return answer === "found"
                ? Effect.void
                : Effect.fail(new MailboxClientError(refusals[answer]));
            }),
        },
        rejects: () => false,
      });

      const waitedFor = new Set<number>();
      let foundAgain = 0;
      let waits = 0;

      for (const [index, step] of steps.entries()) {
        answer = step.down ? "down" : step.answer;

        const known = `did:web:s${step.sender}.example.invalid`;

        const senderDid = step.pass
          ? `did:web:worker${index}.example.invalid`
          : known;

        const receipt = {
          message: { messageId: sample.envelope.aad.messageId, senderDid },
          recipientDid: sample.envelope.aad.recipientDid,
          seq: index + 1,
          state: "accepted",
        };

        if (step.pass) {
          Object.assign(receipt, { via: passFrom(known, senderDid) });
        }

        const event = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.MessageEvent)
        )({
          $type: "sh.mschf.ratking.defs#messageEvent",
          envelope: {
            ...sample.envelope,
            aad: { ...sample.envelope.aad, senderDid },
          },
          receipt,
          seq: index + 1,
        });

        asked.clear();
        lookups = 0;
        marked = 0;

        const opened = yield* setAside(
          event,
          new MailboxClientError({
            error: "UnknownSigningKey",
            reason: "Unknown sender signing key",
          }),
          mark
        ).pipe(
          Effect.raceFirst(
            TestClock.adjust("30 seconds").pipe(
              Effect.andThen(settle),
              Effect.forever
            )
          )
        );

        expect(Option.isSome(opened)).toBe(answer === "found");
        expect([...asked]).toEqual([known]);
        expect(marked).toBe(answer === "down" ? 1 : 0);

        if (lookups > 1) {
          expect(answer).toBe("down");
          waitedFor.add(step.sender);
          waits += 1;
        } else if (answer === "found" && waitedFor.delete(step.sender)) {
          foundAgain += 1;
        }
      }

      expect(waits).toBeLessThanOrEqual(PATIENT_SENDERS + foundAgain);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 }, timeout: 240_000 }
);
