import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxClientError } from "@rat-king/mailbox-client";
import type { ConsumeOptions } from "@rat-king/mailbox-client";
import {
  LOOKUPS_PER_SWEEP,
  WAITING_LIMIT,
  waitingLetters,
} from "@rat-king/ratking-client/waiting-letters";
import {
  Arbitrary,
  Clock,
  Effect,
  Fiber,
  FileSystem,
  Match,
  Option,
  Path,
  Queue,
  Random,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { sealed } from "../../envelope/test/helpers.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import { runModel, savedPlace, startReader } from "./successor-fixture.ts";
import { passFrom, records } from "./unopened-fixture.ts";
import { eventually, pinnedRandom, watchingSleeps } from "./watched-clock.ts";

const SWEEP_MS = 30_000;

const TICK_MS = 10_000;

const LONGEST_WAIT_MS = 600_000;

const QUIET_CHECKS = 10;

const settle = Effect.gen(function* settle() {
  let quiet = 0;

  yield* Effect.sync(() => {
    const writing = process
      .getActiveResourcesInfo()
      .some((resource) => resource.startsWith("FSReq"));

    quiet = writing ? 0 : quiet + 1;

    return quiet >= QUIET_CHECKS;
  }).pipe(
    Effect.tap(() => Effect.sleep("2 millis")),
    Effect.repeat({ times: 5000, until: (settled) => settled }),
    TestClock.withLive
  );
});

const pass = Effect.fn("Test.pass")(function* pass(millis: number) {
  for (let passed = 0; passed < millis; passed += TICK_MS) {
    yield* TestClock.adjust(TICK_MS);
    yield* settle;
  }
});

const NEXT_POLL_MS = 30_000;

const POLLS_PER_LEASE = 11;

const arrival = Effect.fn("Test.arrival")(function* arrival<E, R>(
  check: Effect.Effect<boolean, E, R>,
  polls = 4
) {
  const soon = check.pipe(
    Effect.tap(() => Effect.sleep("2 millis")),
    Effect.repeat({ times: 400, until: (done) => done }),
    TestClock.withLive
  );

  let arrived = yield* soon;

  for (let poll = 0; !arrived && poll < polls; poll += 1) {
    yield* settle;
    yield* TestClock.adjust(NEXT_POLL_MS);
    arrived = yield* soon;
  }

  expect(arrived).toBe(true);
});

type Box = Effect.Success<ReturnType<typeof ackMailbox>>;

const position = Effect.fn("Test.position")(function* position(box: Box) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const { afterSeq } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ afterSeq: Schema.Int }))
  )(yield* fs.readFileString(path.join(box.state, "cursors", "tester.json")));

  return afterSeq;
});

const openReader = Effect.fn("Test.openWaitingReader")(function* openReader(
  box: Box,
  pid: number,
  shown: string[]
) {
  let drained = false;
  const countedEmpty: string[] = [];

  const reader = yield* startReader(
    box.layer,
    {
      alive: () => false,
      env: Option.some("tester"),
      pane: Option.none(),
      pid,
      session: `session-${pid}`,
    },
    (value) => {
      drained = value;
    }
  );

  let live = false;

  yield* reader.live.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        live = true;
      })
    ),
    Effect.forkScoped
  );

  yield* arrival(
    Effect.sync(() => live),
    POLLS_PER_LEASE
  );

  yield* Queue.take(reader.deliveries).pipe(
    Effect.flatMap(({ ack, inbound }) =>
      Effect.gen(function* handle() {
        shown.push(inbound.id);

        const noticed = yield* Effect.sync(() => !drained).pipe(
          Effect.tap(() => Effect.sleep("2 millis")),
          Effect.repeat({ times: 100, until: (seen) => seen }),
          TestClock.withLive
        );

        if (!noticed) {
          countedEmpty.push(inbound.id);
        }

        yield* ack.pipe(Effect.provideService(Random.Random, pinnedRandom));
      })
    ),
    Effect.forever,
    Effect.forkScoped
  );

  return { countedEmpty, drained: () => drained, stop: reader.stop };
});

const Step = Schema.Union([
  Schema.Struct({
    letter: Schema.Literals([
      "damaged",
      "damagedNewcomer",
      "good",
      "newcomer",
      "stranger",
    ]),
    type: Schema.Literal("post"),
  }),
  Schema.Struct({
    answer: Schema.Literals(["down", "forbidden", "found", "missing"]),
    type: Schema.Literal("directory"),
  }),
  Schema.Struct({
    ticks: Schema.Int.check(Schema.isBetween({ maximum: 14, minimum: 1 })),
    type: Schema.Literal("time"),
  }),
  Schema.Struct({ type: Schema.Literal("restart") }),
]);

const overtaken: readonly (typeof Step.Type)[] = [
  { answer: "down", type: "directory" },
  { letter: "newcomer", type: "post" },
  { letter: "damagedNewcomer", type: "post" },
  { letter: "good", type: "post" },
];

interface Model {
  readonly good: string[];
  readonly hopeless: string[];
  readonly judged: Set<string>;
  readonly newcomers: string[];
  highest: number;
  missing: boolean;
  posted: number;
}

it.effect.prop(
  "whatever mix of letters arrives while the directory answers, fails or doesn't know a sender, and however often the reader restarts, every readable letter is shown within two minutes, no letter twice, the inbox never counts as empty while a letter is still being handled, every other letter stays on record, and a letter whose lookup failed is shown by itself within ten minutes of the directory's return, or at the next start if the directory had said no",
  [
    Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(4), Schema.isMaxLength(14))
    ),
  ],
  ([steps]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const shown: string[] = [];
      let pid = 1;
      let reader = yield* openReader(box, pid, shown);

      const model: Model = {
        good: [],
        highest: 0,
        hopeless: [],
        judged: new Set(),
        missing: false,
        newcomers: [],
        posted: 0,
      };

      const onRecord = Effect.gen(function* onRecord() {
        return (yield* records(box.state)).map(({ messageId }) => messageId);
      });

      const agree = Effect.gen(function* agree() {
        yield* eventually("the inbox to count as empty", () =>
          model.good.every((id) => shown.includes(id))
        );
        yield* savedPlace(box.state, model.posted);

        const all = [...model.good, ...model.newcomers, ...model.hopeless];

        yield* onRecord.pipe(
          Effect.map((recorded) =>
            all.every((id) => shown.includes(id) || recorded.includes(id))
          ),
          Effect.tap(() => Effect.sleep("2 millis")),
          Effect.repeat({ times: 1000, until: (accounted) => accounted }),
          TestClock.withLive
        );
        yield* settle;

        expect(new Set(shown).size).toBe(shown.length);
        expect(reader.countedEmpty).toEqual([]);
        expect(shown.filter((id) => model.hopeless.includes(id))).toEqual([]);
        expect((yield* onRecord).toSorted()).toEqual(
          all.filter((id) => !shown.includes(id)).toSorted()
        );

        const at = yield* position(box);
        expect(at).toBeGreaterThanOrEqual(model.highest);
        model.highest = at;

        if (model.missing) {
          for (const id of yield* onRecord) {
            model.judged.add(id);
          }
        }
      });

      const restart = Effect.gen(function* restart() {
        yield* reader.stop;
        pid += 1;
        reader = yield* openReader(box, pid, shown);
        yield* settle;
      });

      yield* runModel([...overtaken, ...steps], model, (state, step) =>
        Effect.gen(function* act() {
          if (step.type === "post") {
            const id = yield* Match.value(step.letter).pipe(
              Match.when("damaged", () =>
                box.add("other", {}, "held", undefined, undefined, true)
              ),
              Match.when("damagedNewcomer", () =>
                box.add("newcomer", {}, "held", undefined, undefined, true)
              ),
              Match.when("good", () => box.add("peer")),
              Match.orElse((letter) => box.add(letter))
            );

            if (
              step.letter === "damaged" ||
              step.letter === "damagedNewcomer"
            ) {
              yield* box.spoil(
                step.letter === "damaged" ? "other" : "newcomer",
                id
              );
              box.notify();
            }

            state.posted += 1;
            ({
              damaged: state.hopeless,
              damagedNewcomer: state.hopeless,
              good: state.good,
              newcomer: state.newcomers,
              stranger: state.hopeless,
            })[step.letter].push(id);

            yield* arrival(
              onRecord.pipe(
                Effect.map(
                  (recorded) => shown.includes(id) || recorded.includes(id)
                )
              )
            );
          } else if (step.type === "directory") {
            box.lookup(() => step.answer);
            state.missing = step.answer === "missing";
          } else if (step.type === "time") {
            yield* pass(step.ticks * TICK_MS);
          } else {
            yield* restart;
          }

          yield* agree;
        })
      );

      box.lookup(() => "found");
      model.missing = false;
      yield* pass(LONGEST_WAIT_MS + SWEEP_MS);
      yield* agree;
      expect(
        model.newcomers.filter(
          (id) => !shown.includes(id) && !model.judged.has(id)
        )
      ).toEqual([]);

      yield* restart;
      yield* eventually("the inbox to count as empty", () => reader.drained());
      yield* agree;
      expect(shown.toSorted()).toEqual(
        [...model.good, ...model.newcomers].toSorted()
      );
      yield* eventually("the inbox to count as empty again", reader.drained);
      expect(yield* position(box)).toBe(model.posted);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 240_000 }
);

type Offer = Parameters<NonNullable<ConsumeOptions["beside"]>>[0];

it.effect.prop(
  "however many senders can't be looked up, the reader asks for at most eight of them every half minute and about each one ever more rarely but never more than ten minutes apart beyond its turn in the queue, holds at most 150 letters itself, asks the mailbox to bring back the rest and any it couldn't write down, never lets a damaged letter push a waiting one out, offers every letter it held once the directory is back, and from then on opens a new sender's letter straight away",
  {
    arrivingFor: Schema.Int.check(
      Schema.isBetween({ maximum: 12, minimum: 1 })
    ),
    damaged: Schema.Int.check(Schema.isBetween({ maximum: 230, minimum: 0 })),
    letters: Schema.Int.check(Schema.isBetween({ maximum: 180, minimum: 1 })),
    outageSweeps: Schema.Int.check(
      Schema.isBetween({ maximum: 110, minimum: 1 })
    ),
    refused: Schema.Boolean,
    restarts: Schema.Boolean,
    senders: Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 1 })),
    writable: Schema.Boolean,
  },
  ({
    arrivingFor,
    damaged,
    letters,
    outageSweeps,
    refused,
    restarts,
    senders,
    writable,
  }) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const swept = sleeping(SWEEP_MS);

        const sweepFor = Effect.fn("Test.sweepFor")(function* sweepFor(
          millis: number
        ) {
          for (let passed = 0; passed < millis; passed += SWEEP_MS) {
            yield* TestClock.adjust(SWEEP_MS);
            yield* swept;
          }
        });

        const fs = yield* FileSystem.FileSystem;
        const state = yield* fs.makeTempDirectoryScoped();
        const path = yield* Path.Path;
        const dir = path.join(state, "quarantine", "tester");

        if (!writable) {
          yield* fs.writeFileString(path.join(state, "quarantine"), "");
        }

        const sample = yield* sealed();
        const events = new Map<number, Defs.MessageEventValue>();
        const asked: { readonly at: number; readonly did: string }[] = [];
        const offered: number[] = [];
        const known = new Set<string>();
        let marked = 0;
        let down = true;
        let refusals = refused ? 1 : 0;

        const recovery = {
          open: (envelope: Defs.EncryptedEnvelopeValue) =>
            Effect.succeed({
              body: "mail",
              senderDid: envelope.aad.senderDid,
              tid: envelope.aad.messageId,
              verified: true as const,
            }),
          refresh: (did: string) =>
            Effect.gen(function* refresh() {
              asked.push({ at: yield* Clock.currentTimeMillis, did });

              if (down) {
                return yield* new MailboxClientError({
                  error: "MailboxUnavailable",
                  reason: "down",
                  status: 503,
                });
              }

              known.add(did);

              return yield* Effect.void;
            }),
        };

        const list = (query: { readonly afterSeq?: number }) =>
          Effect.sync(() => {
            const found = events.get((query.afterSeq ?? 0) + 1);

            return {
              events:
                found === undefined
                  ? []
                  : [
                      {
                        ...found,
                        $type: "sh.mschf.ratking.defs#messageEvent" as const,
                      },
                    ],
              throughSeq: events.size,
            };
          });

        const offer: Offer = (event) =>
          Effect.suspend(() => {
            if (refusals > 0) {
              refusals -= 1;

              return Effect.fail(
                new MailboxClientError({ reason: "busy", status: 503 })
              );
            }

            offered.push(event.seq);

            return Effect.succeed("handled" as const);
          });

        const start = () =>
          waitingLetters({
            dir,
            list,
            name: "tester",
            notice: { forget: () => {}, tell: () => Effect.void },
            recovery,
          });

        const event = Effect.fn("Test.event")(function* event(seq: number) {
          const from = `did:web:s${seq % senders}.example.invalid`;
          const byPass = seq % 3 === 0;

          const senderDid = byPass
            ? `did:web:worker${seq}.example.invalid`
            : from;

          const receipt = {
            message: { messageId: sample.envelope.aad.messageId, senderDid },
            recipientDid: sample.envelope.aad.recipientDid,
            seq,
            state: "accepted",
          };

          if (byPass) {
            Object.assign(receipt, { via: passFrom(from, senderDid) });
          }

          const built = yield* Schema.decodeUnknownEffect(
            Schema.toType(Defs.MessageEvent)
          )({
            $type: "sh.mschf.ratking.defs#messageEvent",
            envelope: {
              ...sample.envelope,
              aad: { ...sample.envelope.aad, senderDid },
            },
            receipt,
            seq,
          });

          events.set(seq, built);

          return built;
        });

        const mark = Effect.sync(() => {
          marked += 1;
        });

        let waiting = start();
        let sweeping = yield* waiting.beside(offer).pipe(Effect.forkScoped);
        yield* swept;

        for (let seq = 1; seq <= letters; seq += 1) {
          yield* waiting.unopenable(
            yield* event(seq),
            new MailboxClientError({
              error: "UnknownSigningKey",
              reason: "Unauthorized sender signing key",
            }),
            mark
          );

          if (seq % Math.ceil(letters / arrivingFor) === 0) {
            yield* sweepFor(SWEEP_MS);
          }
        }

        const held = Math.min(letters, WAITING_LIMIT);
        const handedBack = writable ? letters - held : letters;
        expect(marked).toBe(handedBack);

        for (let extra = 1; extra <= damaged; extra += 1) {
          yield* waiting.unopenable(
            yield* event(letters + extra),
            new MailboxClientError({
              error: "InvalidSignature",
              reason: "Invalid application signature",
            }),
            mark
          );
        }

        expect(marked).toBe(handedBack);
        expect(
          (yield* records(state)).filter(({ seq }) => seq <= letters)
        ).toHaveLength(writable ? held : 0);

        yield* sweepFor(outageSweeps * SWEEP_MS);
        expect(offered).toEqual([]);

        if (restarts) {
          yield* Fiber.interrupt(sweeping);
          asked.length = 0;
          waiting = start();
          sweeping = yield* waiting.beside(offer).pipe(Effect.forkScoped);
          yield* swept;
        } else {
          const ended = yield* Clock.currentTimeMillis;
          const queue = Math.ceil(senders / LOOKUPS_PER_SWEEP) * SWEEP_MS;

          const gaps = [...new Set(asked.map(({ did }) => did))].flatMap(
            (sender) => {
              const lookups = [
                ...asked.filter(({ did }) => did === sender),
                { at: ended },
              ];

              return lookups.slice(1).map(({ at }, index) => ({
                gap: at - (lookups[index]?.at ?? 0),
                index,
                last: index === lookups.length - 2,
              }));
            }
          );

          for (const { gap, index, last } of gaps) {
            expect(gap).toBeLessThanOrEqual(
              Math.min(LONGEST_WAIT_MS, SWEEP_MS * 2 ** index) + queue
            );

            if (!last) {
              expect(gap).toBeGreaterThanOrEqual(
                Math.min(
                  LONGEST_WAIT_MS,
                  SWEEP_MS * 2 ** Math.max(0, index - 1)
                )
              );
            }
          }
        }

        const keptDamaged = (yield* records(state)).flatMap(({ seq }) =>
          seq > letters ? [seq] : []
        );

        down = false;
        yield* sweepFor(LONGEST_WAIT_MS + Math.ceil(senders / 4) * SWEEP_MS);

        expect(offered.toSorted((left, right) => left - right)).toEqual([
          ...Array.from(
            { length: writable || !restarts ? held : 0 },
            (_, index) => index + 1
          ),
          ...(restarts ? keptDamaged : []),
        ]);

        for (const at of new Set(asked.map((lookup) => lookup.at))) {
          expect(
            asked.filter((lookup) => lookup.at === at && at > 0).length
          ).toBeLessThanOrEqual(LOOKUPS_PER_SWEEP);
        }

        expect([...known].every((did) => did.startsWith("did:web:s"))).toBe(
          true
        );

        const opened = yield* waiting.unopenable(
          yield* event(letters + damaged + 1),
          new MailboxClientError({
            error: "UnknownSigningKey",
            reason: "Unauthorized sender signing key",
          }),
          mark
        );

        expect(Option.isSome(opened)).toBe(true);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 240_000 }
);
