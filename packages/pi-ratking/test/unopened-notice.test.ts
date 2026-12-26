import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxClientError } from "@rat-king/mailbox-client";
import type { ConsumeOptions } from "@rat-king/mailbox-client";
import { unopenedNotice } from "@rat-king/ratking-client/unopened-notice";
import { waitingLetters } from "@rat-king/ratking-client/waiting-letters";
import {
  Arbitrary,
  Clock,
  Effect,
  Equal,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { sealed } from "../../envelope/test/helpers.ts";
import { shownIds } from "../src/pending.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import {
  addBy,
  PROJECT,
  session,
  splitNote,
  textOf,
} from "./pi-session-fixture.ts";
import type { Pi } from "./pi-session-fixture.ts";
import { runModel } from "./successor-fixture.ts";
import { passFrom, records } from "./unopened-fixture.ts";
import { eventually, watchingSleeps } from "./watched-clock.ts";

const SWEEP_MS = 30_000;

const SILENT_MS = 600_000;

const NOTES = {
  damaged: "couldn't be opened",
  gone: "couldn't be opened before it left the mailbox",
  silent: "sender can't be looked up yet, still trying",
  unknown: "sender's signing key not found",
};

const Step = Schema.Union([
  Schema.Struct({
    letters: Schema.Array(
      Schema.Literals(["damaged", "newcomer", "stranger"])
    ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
    type: Schema.Literal("post"),
  }),
  Schema.Struct({
    answer: Schema.Literals(["down", "found", "missing"]),
    type: Schema.Literal("directory"),
  }),
  Schema.Struct({
    sweeps: Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 1 })),
    type: Schema.Literal("time"),
  }),
  Schema.Struct({ type: Schema.Literal("leaves") }),
  Schema.Struct({ type: Schema.Literal("restart") }),
  Schema.Struct({
    shown: Schema.Boolean,
    type: Schema.Literal("mail"),
  }),
]);

interface Letter {
  readonly at: number;
  readonly from: string;
  readonly id: string;
  readonly kind: "damaged" | "newcomer" | "stranger";
  readonly seq: number;
  delivered: boolean;
  offered: boolean;
  shown: number;
  status: keyof typeof NOTES | undefined;
}

type Offer = Parameters<NonNullable<ConsumeOptions["beside"]>>[0];

const DIGITS = "234567abcdefghijklmnopqrstuvwxyz";

const didOf = (seq: number) => `did:web:s${seq}.example.invalid`;

const nameOf = (seq: number) =>
  seq % 2 === 0 ? `project/row-${seq}` : didOf(seq);

const refuse = (error: string, status: number) =>
  new MailboxClientError({ error, reason: error, status });

const told = Schema.fromJsonString(Schema.Array(Schema.String));

it.effect.prop(
  "whatever mix of damaged letters, unknown senders and lookup outages, and however often the reader restarts, the next mail names the three newest letters that can't be opened and counts them all, says what is wrong with each, waits ten minutes before naming one whose sender can't be looked up, never names a letter that was delivered, and never names one again after the agent has seen it",
  [
    Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(6), Schema.isMaxLength(24))
    ),
  ],
  ([steps]) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const swept = sleeping(SWEEP_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const state = yield* fs.makeTempDirectoryScoped();
        const dir = path.join(state, "quarantine", "tester");
        const file = path.join(state, "unopened-told", "tester.json");
        const sample = yield* sealed();
        const letters: Letter[] = [];
        const events = new Map<number, Defs.MessageEventValue>();
        let directory: "down" | "found" | "missing" = "found";

        const judge = (letter: Letter): keyof typeof NOTES | undefined => {
          if (directory === "down") {
            return "silent";
          }

          if (directory === "missing" || letter.kind === "stranger") {
            return "unknown";
          }

          if (!events.has(letter.seq)) {
            return "gone";
          }

          return letter.kind === "damaged" ? "damaged" : undefined;
        };

        const recovery = {
          open: (envelope: Defs.EncryptedEnvelopeValue) => {
            const letter = letters.find(
              ({ id }) => id === envelope.aad.messageId
            );

            return letter?.kind === "newcomer"
              ? Effect.succeed({
                  body: "mail",
                  senderDid: envelope.aad.senderDid,
                  tid: envelope.aad.messageId,
                  verified: true as const,
                })
              : Effect.fail(refuse("InvalidSignature", 401));
          },
          refresh: (did: string) =>
            Effect.suspend(() => {
              const letter = letters.find(({ seq }) => didOf(seq) === did);

              if (letter === undefined) {
                return Effect.die(`Nobody wrote as ${did}`);
              }

              letter.status = judge(letter);

              if (letter.status === "silent") {
                return Effect.fail(refuse("MailboxUnavailable", 503));
              }

              return letter.status === "unknown"
                ? Effect.fail(refuse("NotFound", 404))
                : Effect.void;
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
              throughSeq: letters.length,
            };
          });

        const deliver = (seq: number) => {
          for (const letter of letters) {
            if (letter.seq === seq) {
              expect(letter.delivered).toBe(false);
              letter.delivered = true;
            }
          }
        };

        const offer: Offer = (event) =>
          Effect.sync(() => {
            deliver(event.seq);

            return "handled" as const;
          });

        const open = Effect.gen(function* open() {
          const notice = yield* unopenedNotice({
            dir,
            file,
            nameOf: (did) =>
              Effect.succeed(
                Option.fromNullishOr(
                  letters.find(({ seq }) => didOf(seq) === did && seq % 2 === 0)
                ).pipe(Option.map(({ seq }) => nameOf(seq)))
              ),
          });

          const reader = waitingLetters({
            dir,
            list,
            name: "tester",
            notice,
            recovery,
          });

          const sweeping = yield* reader.beside(offer).pipe(Effect.forkScoped);
          yield* swept;

          return { notice, reader, sweeping };
        });

        let current = yield* open;

        const restart = Effect.gen(function* restart() {
          yield* Fiber.interrupt(current.sweeping);

          for (const letter of letters) {
            letter.offered = letter.shown > 0;
            letter.status = undefined;
          }

          current = yield* open;
        });

        const pass = Effect.fn("Test.pass")(function* pass(sweeps: number) {
          for (let count = 0; count < sweeps; count += 1) {
            yield* TestClock.adjust(SWEEP_MS);
            yield* swept;
          }
        });

        const post = Effect.fn("Test.post")(function* post(
          kind: Letter["kind"]
        ) {
          const seq = letters.length + 1;
          const { aad } = sample.envelope;
          const messageId = `${aad.messageId.slice(0, -3)}${DIGITS[Math.floor(seq / 32)]}${DIGITS[seq % 32]}a`;
          const byPass = seq % 3 === 0;

          const senderDid = byPass
            ? `did:web:worker${seq}.example.invalid`
            : didOf(seq);

          const letter: Letter = {
            at: yield* Clock.currentTimeMillis,
            delivered: false,
            from: nameOf(seq),
            id: messageId,
            kind,
            offered: false,
            seq,
            shown: 0,
            status: kind === "damaged" ? "damaged" : "silent",
          };

          const receipt = {
            message: { messageId, senderDid },
            recipientDid: aad.recipientDid,
            seq,
            state: "accepted",
          };

          const event = yield* Schema.decodeUnknownEffect(
            Schema.toType(Defs.MessageEvent)
          )({
            $type: "sh.mschf.ratking.defs#messageEvent",
            envelope: {
              ...sample.envelope,
              aad: { ...aad, messageId, senderDid },
            },
            receipt: byPass
              ? { ...receipt, via: passFrom(didOf(seq), senderDid) }
              : receipt,
            seq,
          });

          letters.push(letter);
          events.set(seq, event);

          const opened = yield* current.reader.unopenable(
            event,
            refuse(
              kind === "damaged" ? "InvalidSignature" : "UnknownSigningKey",
              401
            ),
            Effect.die("The record could not be written")
          );

          if (Option.isSome(opened)) {
            deliver(seq);
          }
        });

        const mail = Effect.fn("Test.mail")(function* mail(shown: boolean) {
          const now = yield* Clock.currentTimeMillis;

          const due = letters
            .filter(
              ({ at, delivered, offered, status }) =>
                !delivered &&
                !offered &&
                status !== undefined &&
                (status !== "silent" || now >= at + SILENT_MS)
            )
            .toReversed();

          const line = current.notice.take();
          expect(Option.isSome(line)).toBe(due.length > 0);

          if (Option.isNone(line)) {
            return;
          }

          const [heading, ...rows] = line.value.text.split("\n");
          expect(heading).toContain("Nobody has checked");
          expect(heading).toMatch(new RegExp(`\\(${due.length}\\)$`, "u"));
          expect(rows).toEqual([
            ...due
              .slice(0, 3)
              .map(
                ({ from, id, status }) =>
                  `- ${NOTES[status ?? "gone"]}: from "${from}" · id "${id}"`
              ),
            ...(due.length > 3 ? ["Only the newest 3 are listed."] : []),
          ]);

          for (const letter of due) {
            letter.offered = true;
          }

          if (shown) {
            yield* line.value.told;

            for (const letter of due) {
              letter.shown += 1;
            }

            const kept = yield* fs
              .readFileString(file)
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(told)));

            expect(kept.toSorted()).toEqual(
              letters
                .flatMap(({ delivered, id, seq, shown: seen }) =>
                  seen > 0 && !delivered ? [`${seq}/${id}`] : []
                )
                .toSorted()
            );
          }
        });

        yield* runModel(steps, letters, (_letters, step) =>
          Effect.gen(function* act() {
            if (step.type === "post") {
              yield* Effect.forEach(step.letters, post, { discard: true });
            } else if (step.type === "directory") {
              directory = step.answer;
            } else if (step.type === "time") {
              yield* pass(step.sweeps);
            } else if (step.type === "restart") {
              yield* restart;
            } else if (step.type === "leaves") {
              const last = letters.findLast(({ delivered }) => !delivered);
              events.delete(last?.seq ?? 0);
            } else {
              yield* mail(step.shown);
            }
          })
        );

        const tenMinutes = pass(SILENT_MS / SWEEP_MS);

        directory = "down";
        yield* post("newcomer");
        events.delete(letters.length);
        directory = "found";
        yield* tenMinutes;
        yield* mail(true);

        directory = "down";
        yield* post("newcomer");
        yield* post("damaged");
        yield* restart;
        yield* mail(true);
        yield* tenMinutes;
        yield* mail(true);
        directory = "found";
        yield* tenMinutes;
        yield* post("damaged");
        yield* mail(true);
        yield* restart;
        yield* tenMinutes;
        yield* mail(true);

        for (const letter of letters) {
          expect(letter.shown).toBeLessThanOrEqual(1);
          expect(letter.delivered || letter.shown === 1).toBe(true);
        }

        expect((yield* records(state)).map(({ seq }) => seq)).toEqual(
          letters.flatMap(({ delivered, seq }) => (delivered ? [] : [seq]))
        );
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 100 }, timeout: 240_000 }
);

const LINE = "Mail for you that couldn't be opened";

it.live.prop(
  "a letter that can't be opened sends the agent nothing by itself; one line about it stands below the header of the next mail or turn notice, never in a wake; that mail arrives exactly as it would have without it, comes back if that mail was never shown, and doesn't come back once it was",
  {
    crashes: Schema.Boolean,
    way: Schema.Literals(["copy", "direct", "quiet", "turn"]),
  },
  ({ crashes, way }) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox({}, PROJECT);
      const real: Pi = { crashes: false, history: [], sent: [] };
      let pi = yield* session(box, real);

      const mail = Effect.fn("Test.mail")(function* mail(
        body: string,
        by: Parameters<typeof addBy>[1] = way
      ) {
        const before = real.sent.length;
        const id = yield* addBy(box, by, body);

        const carried = () =>
          real.sent
            .slice(before)
            .filter(([message]) =>
              shownIds({ ...message, role: "custom" }).includes(id)
            );

        yield* pi.turnUntil(`${body} to be sent`, () => carried().length > 0);

        const [sent] = carried();

        return { delivery: sent?.[1], id, text: textOf(sent) };
      });

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const recorded = Effect.gen(function* recorded() {
        const [record] = yield* records(box.state, `${PROJECT}.tester`);

        const { ino } = yield* fs.stat(
          path.join(
            box.state,
            "quarantine",
            `${PROJECT}.tester`,
            `${record?.seq}.json`
          )
        );

        return ino;
      }).pipe(Effect.option);

      const plain = yield* mail("before");
      expect(plain.text).not.toContain(LINE);

      const damaged = yield* box.add("newcomer", {}, "held");
      yield* box.spoil("newcomer", damaged);
      box.notify();
      yield* recorded.pipe(
        Effect.tap(() => Effect.sleep("2 millis")),
        Effect.repeat({ times: 5000, until: Option.isSome })
      );

      expect((yield* mail("a wake", "wake")).text).not.toContain(LINE);
      real.crashes = crashes;
      const carrying = yield* mail("carries it");
      expect(real.sent).toHaveLength(3);
      const { note, rest } = splitNote(carrying.text, "📪");
      expect(note).toEqual([
        expect.stringMatching(/^📪 .*\(1\)$/u),
        `- couldn't be opened: from "did:web:newcomer.agents.example.invalid" · id "${damaged}"`,
      ]);
      expect(rest).toBe(
        plain.text
          .replaceAll(plain.id, carrying.id)
          .replaceAll("before", "carries it")
      );
      expect(carrying.delivery).toEqual(plain.delivery);

      if (crashes) {
        yield* Effect.sleep("300 millis");
      } else {
        yield* eventually("the acknowledgement", () =>
          box.acked.includes(carrying.id)
        );
        expect((yield* mail("after")).text).not.toContain(LINE);
      }

      yield* pi.end;
      real.crashes = false;
      real.sent.length = 0;

      const last = yield* recorded;
      pi = yield* session(box, real);
      yield* recorded.pipe(
        Effect.tap(() => Effect.sleep("2 millis")),
        Effect.repeat({
          times: 5000,
          until: (now) => !Equal.equals(now, last),
        })
      );
      yield* mail("next day");
      yield* mail("day after");

      expect(
        real.sent.filter((sent) => textOf(sent).includes(damaged))
      ).toHaveLength(crashes ? 1 : 0);
      yield* pi.end;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 240_000 }
);
