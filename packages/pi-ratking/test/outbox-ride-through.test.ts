/* oxlint-disable effect-tests/no-manual-effect-runtime-in-tests -- fast-check commands bridge back into the owning Effect context. */

// @effect-diagnostics asyncFunction:off -- fast-check commands are the Promise boundary under test.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { attend, Verdicts } from "@rat-king/ratking-client/attend";
import { Directory } from "@rat-king/ratking-client/directory";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { provisionLabel } from "@rat-king/ratking-client/name";
import type { FlushReport } from "@rat-king/ratking-client/outbox";
import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { QUEUED_LINE } from "@rat-king/ratking-client/queued";
import {
  ADMISSION_TRIES,
  OutboxTiming,
  QUEUE_TRIES,
  RatKing,
  ReaderState,
} from "@rat-king/ratking-client/ratking";
import type { OutboxTimingValue } from "@rat-king/ratking-client/ratking";
import {
  readReceipts,
  writeGaps,
} from "@rat-king/ratking-client/receipt-ledger";
import {
  Arbitrary,
  Clock,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Metric,
  Option,
  PlatformError,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import * as fc from "fast-check";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { secretOf } from "../../ratking-client/test/secret-inputs.ts";
import { notDeliveredText, queuedResult, runAction } from "../src/tool.ts";
import { fakeMailbox, quietSocket } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";

type WireMode = "up" | "down" | "lose" | "stall" | "refuse";

interface Admission {
  readonly bytes: string;
  readonly id: string;
  readonly wakeReason: string | undefined;
}

interface Wire {
  mode: WireMode;
  readonly admitted: Admission[];
  sends: number;
  onSend: Effect.Effect<void>;
}

const SendInput = Schema.Struct({
  envelope: Schema.Struct({
    aad: Schema.Struct({
      messageId: Schema.String,
      recipientDid: Schema.String,
      senderDid: Schema.String,
    }),
  }),
  wakeReason: Schema.optionalKey(Schema.String),
});

const RawInput = Schema.Struct({ envelope: Schema.Json });

const dropped = (
  request: HttpClientRequest.HttpClientRequest,
  code = "ECONNREFUSED"
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      cause: new TypeError("fetch failed", { cause: { code } }),
      request,
    }),
  });

const flakyMailbox = () => {
  const wire: Wire = {
    admitted: [],
    mode: "up",
    onSend: Effect.void,
    sends: 0,
  };

  const http = HttpClient.make((request) =>
    Effect.gen(function* mailbox() {
      if (request.url.endsWith("sh.mschf.ratking.mailbox.send")) {
        wire.sends += 1;
        yield* wire.onSend;
      }

      if (wire.mode === "down") {
        return yield* Effect.fail(dropped(request));
      }

      if (
        !request.url.endsWith("sh.mschf.ratking.mailbox.send") ||
        !Predicate.isTagged(request.body, "Uint8Array")
      ) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "MailboxUnavailable" }, { status: 503 })
        );
      }

      if (wire.mode === "stall") {
        return yield* Effect.never;
      }

      if (wire.mode === "refuse") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { error: "InvalidRequest", message: "refused" },
            { status: 400 }
          )
        );
      }

      const text = new TextDecoder().decode(request.body.body);

      const raw = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(RawInput)
      )(text).pipe(Effect.orDie);

      const input = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(SendInput)
      )(text).pipe(Effect.orDie);

      const { aad } = input.envelope;
      const bytes = JSON.stringify(raw.envelope);

      const existing = wire.admitted.find(
        (entry) => entry.id === aad.messageId
      );

      if (existing !== undefined && existing.bytes !== bytes) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "Conflict" }, { status: 409 })
        );
      }

      if (existing === undefined) {
        wire.admitted.push({
          bytes,
          id: aad.messageId,
          wakeReason: input.wakeReason,
        });
      }

      if (wire.mode === "lose") {
        return yield* Effect.fail(dropped(request, "ECONNRESET"));
      }

      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          receipt: {
            message: { messageId: aad.messageId, senderDid: aad.senderDid },
            recipientDid: aad.recipientDid,
            seq:
              wire.admitted.findIndex((entry) => entry.id === aad.messageId) +
              1,
            state: "accepted",
          },
        })
      );
    })
  );

  return { http, wire };
};

const ME = "tester";

const QUIET_TICKS: OutboxTimingValue = {
  flushFloorMs: 0,
  holdMs: 120_000,
  tickCapMs: 1e9,
  tickMs: 1e9,
  ttlMs: 7_200_000,
};

const facts = (overrides: Partial<SessionFacts> = {}): SessionFacts => ({
  alive: () => false,
  env: Option.some(ME),
  pane: Option.none(),
  pid: 1,
  reads: false,
  session: "outbox-test",
  ...overrides,
});

const admittedIds = (wire: Wire) => wire.admitted.map((entry) => entry.id);

const parkedIds = (state: string) =>
  Effect.gen(function* listParked() {
    const fs = yield* FileSystem.FileSystem;
    const directory = `${state}/outbox/${provisionLabel(ME)}`;

    if (!(yield* fs.exists(directory))) {
      return [];
    }

    return (yield* fs.readDirectory(directory))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .toSorted()
      .map((name) => name.replace(/^.*-/u, "").replace(/\.json$/u, ""));
  });

const withPeer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* recordPeer() {
    const directory = yield* Directory;
    const peer = yield* identity("did:web:peer.agents.example.invalid");

    yield* directory.record("peer", yield* document(peer));

    return yield* effect;
  });

const sendId = (body: string, options: { readonly encrypt?: boolean } = {}) =>
  RatKing.use((ratking) => ratking.send("peer", body, options)).pipe(
    Effect.map((delivered) => ({ id: delivered.id, queued: false })),
    Effect.catchTag("Queued", (queued) =>
      Effect.succeed({ id: queued.id, queued: true })
    )
  );

it.live.prop(
  "a lost admission reply followed by refusals never invites a duplicate or persists backup advice in the next queued item",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.gen(function* outage() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const directory = `${state}/outbox/${provisionLabel(ME)}`;
      const now = Date.UTC(2026, 11, 24, 10, 55);
      const clock = yield* Clock.Clock;
      const offset = now - (yield* Clock.currentTimeMillis);

      const shifted = () => clock.currentTimeMillisUnsafe() + offset;

      yield* Effect.gen(function* drive() {
        const client = yield* RatKing;

        yield* client.run(facts(), () => Effect.void);
        wire.mode = "lose";
        wire.onSend = Effect.sync(() => {
          if (wire.sends > 1) {
            wire.mode = "down";
          }
        });

        const lost = yield* client
          .send("peer", "first", { encrypt, queue: false })
          .pipe(Effect.flip);

        expect(wire.admitted).toHaveLength(1);
        expect(wire.sends).toBeGreaterThan(1);
        expect(lost).toMatchObject({ code: "Uncertain" });

        if (Predicate.isTagged(lost, "NotDelivered")) {
          const shown = notDeliveredText(lost, now);

          expect(shown).toContain(
            "It may have landed; check before resending."
          );
          expect(shown).not.toMatch(/try again|nothing reached/iu);
        }

        for (const body of ["next", "last"]) {
          const parked = yield* client
            .send("peer", body, { encrypt })
            .pipe(Effect.flip);

          expect(parked._tag).toBe("Queued");

          if (Predicate.isTagged(parked, "Queued")) {
            const shown = queuedResult(parked, now).text;

            expect(shown).toContain("Do not resend.");
            expect(shown).toContain("nightly backup");
            expect(parked.reason).not.toMatch(/nightly backup|try again/iu);
          }
        }

        expect(yield* parkedIds(state)).toHaveLength(2);

        for (const file of yield* fs.readDirectory(directory)) {
          expect(yield* fs.readFileString(`${directory}/${file}`)).not.toMatch(
            /nightly backup|try again/iu
          );
        }
      }).pipe(
        withPeer,
        Effect.provideService(OutboxTiming, QUIET_TICKS),
        Effect.provide(harness(state, http)),
        Effect.provideService(Clock.Clock, {
          currentTimeMillis: Effect.sync(shifted),
          currentTimeMillisUnsafe: shifted,
          currentTimeNanos: Effect.sync(() => BigInt(shifted()) * 1_000_000n),
          currentTimeNanosUnsafe: () => BigInt(shifted()) * 1_000_000n,
          monotonicTimeNanos: clock.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) => clock.sleep(duration),
        })
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 60_000 }
);

const Step = Schema.Literals(["up", "down", "lose", "send", "flush"]);

type StepValue = typeof Step.Type;

interface Model {
  mode: WireMode;
  admitted: string[];
  queue: string[];
}

const admit = (model: Model, id: string) => {
  if (!model.admitted.includes(id)) {
    model.admitted.push(id);
  }
};

const flushModel = (model: Model) => {
  if (model.mode === "up") {
    for (const id of model.queue) {
      admit(model, id);
    }

    model.queue = [];
  } else if (model.mode === "lose") {
    const [head] = model.queue;

    if (head !== undefined) {
      admit(model, head);
    }
  }
};

interface Observed {
  readonly admitted: readonly string[];
  readonly parked: readonly string[];
  readonly sent?: { readonly id: string; readonly queued: boolean };
}

type Real = (step: StepValue) => Promise<Observed>;

class Command implements fc.AsyncCommand<Model, Real> {
  readonly step: StepValue;

  constructor(step: StepValue) {
    this.step = step;
  }

  check() {
    return this.step.length > 0;
  }

  async run(model: Model, real: Real) {
    const observed = await real(this.step);

    this.apply(model, observed.sent);

    expect(observed.admitted).toEqual(model.admitted);
    expect(observed.parked).toEqual(model.queue);
  }

  apply(model: Model, sent: Observed["sent"]) {
    if (this.step === "up" || this.step === "down" || this.step === "lose") {
      model.mode = this.step;

      return;
    }

    if (this.step === "flush") {
      flushModel(model);

      return;
    }

    if (sent === undefined) {
      throw new Error("send returned nothing");
    }

    const backlog = model.queue.length > 0;

    flushModel(model);

    expect(sent.queued).toBe(model.mode !== "up");

    if (model.mode === "up") {
      admit(model, sent.id);
    } else {
      if (model.mode === "lose" && !backlog) {
        admit(model, sent.id);
      }

      model.queue.push(sent.id);
    }
  }

  toString() {
    return this.step;
  }
}

it.live.prop(
  "parked mail lands exactly once and in send order through any run of outages, lost responses and recoveries",
  [Arbitrary.schema(Schema.Array(Step).check(Schema.isMaxLength(12)))],
  ([steps]) =>
    Effect.gen(function* model() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      let count = 0;

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        const inner = yield* Effect.context<RatKing | FileSystem.FileSystem>();

        const observe = (sent?: Observed["sent"]) =>
          parkedIds(state).pipe(
            Effect.map((parked): Observed => {
              const seen = { admitted: admittedIds(wire), parked };

              return sent === undefined ? seen : { ...seen, sent };
            }),
            Effect.orDie
          );

        const real: Real = async (step) => {
          if (step === "up" || step === "down" || step === "lose") {
            wire.mode = step;

            return await Effect.runPromiseWith(inner)(observe());
          }

          if (step === "flush") {
            return await Effect.runPromiseWith(inner)(
              ratking.flush.pipe(Effect.orDie, Effect.andThen(observe()))
            );
          }

          count += 1;

          return await Effect.runPromiseWith(inner)(
            sendId(`message ${count}`).pipe(
              Effect.provideService(OutboxTiming, QUIET_TICKS),
              Effect.orDie,
              Effect.flatMap((sent) => observe(sent))
            )
          );
        };

        yield* Effect.promise(async () => {
          await fc.asyncModelRun(
            () => ({
              model: { admitted: [], mode: "up", queue: [] } satisfies Model,
              real,
            }),
            [
              ...steps.map((step) => new Command(step)),
              new Command("up"),
              new Command("flush"),
            ]
          );
        });

        const ids = admittedIds(wire);

        expect(new Set(ids).size).toBe(ids.length);
        expect(yield* parkedIds(state)).toEqual([]);
        expect(ids).toHaveLength(count);
        const rows = yield* readReceipts(state, { from: ME });
        expect(rows.map((row) => row.id)).toEqual(ids);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 }, timeout: 120_000 }
);

it.live.prop(
  "parked mail survives a stale held fence or an acquiring reader without borrowing a lease",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.forEach([false, true], (held) =>
      Effect.gen(function* replayLease() {
        const fs = yield* FileSystem.FileSystem;
        const state = yield* fs.makeTempDirectoryScoped();
        const mailbox = fakeMailbox("accept");
        const fences: (string | undefined)[] = [];
        let mode: "down" | "mismatch" | "up" = "down";

        const http = HttpClient.make((request) =>
          Effect.gen(function* respond() {
            if (!held && request.url.endsWith(".acquireLease")) {
              return yield* Effect.never;
            }

            if (request.url.endsWith(".mailbox.send")) {
              if (mode === "down") {
                return yield* Effect.fail(dropped(request));
              }

              if (
                mode === "mismatch" &&
                Predicate.isTagged(request.body, "Uint8Array")
              ) {
                const input = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(
                    Schema.Struct({
                      leaseId: Schema.optionalKey(Schema.String),
                    })
                  )
                )(new TextDecoder().decode(request.body.body)).pipe(
                  Effect.orDie
                );

                fences.push(input.leaseId);

                return HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { error: "LeaseMismatch", message: "stale" },
                    { status: 409 }
                  )
                );
              }
            }

            return yield* mailbox.http.execute(request);
          })
        );

        yield* Effect.gen(function* reconnect() {
          const client = yield* RatKing;
          yield* client.run(facts({ reads: true }), () => Effect.void);

          if (held) {
            yield* client.status.pipe(
              Effect.repeat({
                schedule: Schedule.spaced("10 millis"),
                until: ({ reader }) => ReaderState.$is("Live")(reader),
              }),
              Effect.timeout("5 seconds")
            );
          }

          const sent = yield* sendId("queued during a drop", { encrypt });
          expect(sent.queued).toBe(true);
          mode = "mismatch";
          const start = mailbox.calls.length;
          const stalled = yield* client.flush;
          expect(fences).toEqual([held ? "3mxcx45mn7sex" : undefined]);
          expect(
            mailbox.calls
              .slice(start)
              .some((call) => call.endsWith(".resolveLease"))
          ).toBe(false);
          expect(stalled.failed).toEqual([]);
          expect(stalled.remaining).toBe(1);
          mode = "up";
          expect(
            (yield* client.flush).delivered.map((entry) => entry.messageId)
          ).toEqual([sent.id]);
          yield* client.flush;
          expect(mailbox.requests.map((entry) => entry.aad.messageId)).toEqual([
            sent.id,
          ]);
        }).pipe(
          withPeer,
          Effect.provideService(OutboxTiming, QUIET_TICKS),
          Effect.provide(Layer.provideMerge(harness(state, http), quietSocket))
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    ),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live.prop(
  "a send the mailbox admitted but whose response was lost lands exactly once after a flush, never twice",
  [Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 }))],
  ([sends]) =>
    Effect.gen(function* lost() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "lose";

        const ids: string[] = [];

        for (let index = 0; index < sends; index += 1) {
          const sent = yield* sendId(`lost ${index}`);

          expect(sent.queued).toBe(true);
          ids.push(sent.id);
        }

        expect(admittedIds(wire)).toEqual(ids.slice(0, 1));
        expect(yield* parkedIds(state)).toEqual(ids);

        wire.mode = "up";

        const report = yield* ratking.flush;

        expect(report.delivered.map((entry) => entry.messageId)).toEqual(ids);
        expect(admittedIds(wire)).toEqual(ids);
        expect(yield* parkedIds(state)).toEqual([]);

        yield* ratking.flush;

        expect(admittedIds(wire)).toEqual(ids);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);

it.live.prop(
  "a parked primary and its quiet copy produce distinct receipts only when replay confirms admission",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.gen(function* copies() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const directory = yield* Directory;
        const other = yield* identity("did:web:other.agents.example.invalid");
        yield* directory.record("other", yield* document(other));
        const client = yield* RatKing;
        yield* client.run(facts(), () => Effect.void);
        wire.mode = "down";

        const queued = yield* client
          .send("peer", "private", { cc: ["other"], encrypt })
          .pipe(Effect.flip);

        expect(queued._tag).toBe("Queued");
        expect(yield* readReceipts(state, { from: ME })).toEqual([]);
        wire.mode = "up";
        yield* client.flush;
        const rows = yield* readReceipts(state, { from: ME });
        expect(rows.map((row) => row.to)).toEqual(["peer", "other"]);
        expect(rows.map((row) => row.id)).toEqual(admittedIds(wire));
        expect(yield* parkedIds(state)).toEqual([]);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live.prop(
  "restarting on either side of the receipt append recovers exactly one original-session row before retiring replay",
  [Schema.Boolean],
  ([afterSync]) =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const secrets = new Map<string, string>();
      const directory = `${state}/receipts`;

      const crash: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          (afterSync ? file === directory : file.startsWith(`${directory}/`))
            ? Effect.interrupt
            : fs.open(file, options),
      };

      const result = yield* Effect.gen(function* beforeCrash() {
        const client = yield* RatKing;
        yield* client.run(facts(), () => Effect.void);
        yield* sendId("private");
      }).pipe(
        withPeer,
        Effect.provideService(OutboxTiming, { ...QUIET_TICKS, holdMs: 0 }),
        Effect.provide(harness(state, http, [], { secrets }, crash)),
        Effect.exit
      );

      expect(Exit.hasInterrupts(result)).toBe(true);
      expect(wire.admitted).toHaveLength(1);
      expect(yield* parkedIds(state)).toEqual(admittedIds(wire));
      expect(yield* readReceipts(state, { from: ME })).toHaveLength(
        afterSync ? 1 : 0
      );

      yield* Effect.gen(function* recover() {
        const client = yield* RatKing;
        yield* client.run(facts({ session: "recovery" }), () => Effect.void);
        yield* client.flush;
      }).pipe(Effect.provide(harness(state, http, [], { secrets })));

      expect(yield* parkedIds(state)).toEqual([]);
      expect(yield* readReceipts(state, { from: ME })).toEqual([
        expect.objectContaining({
          id: admittedIds(wire)[0],
          senderSession: "outbox-test",
          seq: 1,
          to: "peer",
        }),
      ]);
      const [file] = yield* fs.readDirectory(directory);
      const raw = yield* fs.readFileString(`${directory}/${file}`);
      expect(raw.trim().split("\n")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.live.prop(
  "ENOSPC on direct or replay acceptance retains the receipt for local repair without resending",
  [Schema.Boolean, Schema.Boolean],
  ([encrypt, replay]) =>
    Effect.gen(function* recoverReceipt() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      const full = Schema.TaggedStruct("Unknown", {
        cause: Schema.Struct({ code: Schema.String }),
        method: Schema.String,
        module: Schema.String,
      }).make({
        cause: { code: "ENOSPC" },
        method: "open",
        module: "FileSystem",
      });

      let fullDisk = true;

      const disk: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          fullDisk && file.startsWith(`${state}/receipts/`)
            ? Effect.fail(PlatformError.systemError(full))
            : fs.open(file, options),
      };

      yield* Effect.gen(function* drive() {
        const client = yield* RatKing;
        yield* client.run(facts(), () => Effect.void);
        const before = yield* Metric.value(writeGaps);
        wire.mode = replay ? "down" : "up";
        const sent = yield* sendId("private", { encrypt });
        expect(sent.queued).toBe(replay);

        if (replay) {
          wire.mode = "up";
          const report = yield* client.flush;
          expect(report.remaining).toBe(1);
        }

        expect(admittedIds(wire)).toEqual([sent.id]);
        expect((yield* Metric.value(writeGaps)).count).toBe(before.count + 1);
        expect(yield* parkedIds(state)).toEqual([sent.id]);
        const { sends } = wire;
        wire.mode = "down";
        expect((yield* client.flush).remaining).toBe(1);
        fullDisk = false;
        yield* client.flush;
        expect(yield* parkedIds(state)).toEqual([]);
        expect(wire.sends).toBe(sends);
        const rows = yield* readReceipts(state, { from: ME });
        expect(rows.map((row) => row.id)).toEqual([sent.id]);
      }).pipe(withPeer, Effect.provide(harness(state, http, [], {}, disk)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 60_000 }
);

it.live(
  "a send whose caller deadline cuts it off mid-request comes back queued, and its parked envelope lands once after the hold",
  () =>
    Effect.gen(function* stalled() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "stall";

        const now = yield* Clock.currentTimeMillis;

        const sent = yield* sendId("stalled").pipe(
          Effect.catch((error) =>
            Effect.succeed({ error: error._tag, id: "", queued: false })
          ),
          Effect.provideService(Deadline.Deadline, now + 1500),
          Effect.provideService(OutboxTiming, { ...QUIET_TICKS, holdMs: 0 })
        );

        expect(sent).toMatchObject({ queued: true });
        expect(yield* parkedIds(state)).toEqual([sent.id]);

        wire.mode = "up";
        yield* ratking.flush;

        expect(admittedIds(wire)).toEqual([sent.id]);
        expect(yield* parkedIds(state)).toEqual([]);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

const Refusal = Schema.Literals(["credential", "self", "invalid", "rejected"]);

it.live.prop(
  "credential refusals, validation errors and mailbox rejections fail loudly and never park",
  [Refusal, Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 }))],
  ([refusal, seed]) =>
    Effect.gen(function* refusals() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = refusal === "rejected" ? "refuse" : "down";

        const to = {
          credential: "peer",
          invalid: "Not A Name!",
          rejected: "peer",
          self: ME,
        }[refusal];

        const body =
          refusal === "credential"
            ? `here: ${secretOf("github-token", seed)}`
            : "hello";

        const failure = yield* ratking.send(to, body).pipe(Effect.flip);

        expect(failure._tag).toBe("NotDelivered");
        expect(yield* parkedIds(state)).toEqual([]);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

it.live.prop(
  "a parked encrypted send holds only the sealed envelope, in a 0600 file under a 0700 directory",
  [Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(64))],
  ([secretish]) =>
    Effect.gen(function* atRest() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const marker = `marker-${Buffer.from(secretish).toString("hex")}`;

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "down";

        const sent = yield* sendId(marker, { encrypt: true });

        expect(sent.queued).toBe(true);

        const directory = `${state}/outbox/${provisionLabel(ME)}`;
        const [name] = yield* fs.readDirectory(directory);
        const file = `${directory}/${name ?? ""}`;
        const stored = yield* fs.readFileString(file);

        expect(stored).toContain(sent.id);
        expect(stored).not.toContain(marker);
        expect(stored).not.toContain(Buffer.from(marker).toString("base64"));
        expect((yield* fs.stat(file)).mode.toString(8).slice(-3)).toBe("600");
        expect((yield* fs.stat(directory)).mode.toString(8).slice(-3)).toBe(
          "700"
        );
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, timeout: 60_000 }
);

const awaitTrue = (condition: () => boolean) =>
  Effect.suspend(() =>
    condition() ? Effect.void : Effect.fail("waiting")
  ).pipe(
    Effect.retry(
      Schedule.spaced("20 millis").pipe(
        Schedule.upTo({ duration: "10 seconds" })
      )
    ),
    Effect.ignore
  );

it.live(
  "the reader's own flush delivers parked mail once the mailbox is back, and expiry leaves admission explicitly unconfirmed",
  () =>
    Effect.gen(function* reader() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const notices: (Inbound | InboundRecord)[] = [];
      const reports: FlushReport[] = [];

      const delivered = () =>
        reports.flatMap((report) =>
          report.delivered.map((entry) => entry.messageId)
        );

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(
            facts({
              onOutbox: (report) => {
                reports.push(report);
              },
            }),
            (inbound) =>
              Effect.sync(() => {
                notices.push(inbound);
              })
          )
          .pipe(
            Effect.provideService(OutboxTiming, {
              ...QUIET_TICKS,
              tickCapMs: 40,
              tickMs: 20,
            })
          );

        wire.mode = "down";

        const kept = yield* sendId("kept");

        const doomed = yield* sendId("doomed").pipe(
          Effect.provideService(OutboxTiming, { ...QUIET_TICKS, ttlMs: 0 })
        );

        expect([kept.queued, doomed.queued]).toEqual([true, true]);

        const status = yield* ratking.status;

        expect(status.outbox?.queued).toBeGreaterThanOrEqual(1);

        yield* awaitTrue(() => notices.length > 0);

        const [notice] = notices;

        expect(
          notice !== undefined && "body" in notice ? notice.body : ""
        ).toContain("DELIVERY UNCONFIRMED: Uncertain");
        expect(admittedIds(wire)).not.toContain(doomed.id);

        wire.mode = "up";

        yield* awaitTrue(() => admittedIds(wire).includes(kept.id));

        expect(admittedIds(wire)).toEqual([kept.id]);

        yield* awaitTrue(() => delivered().length > 0);

        expect(delivered()).toEqual([kept.id]);
        expect(yield* parkedIds(state)).toEqual([]);
        expect((yield* ratking.status).outbox?.failed).toBe(1);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live.prop(
  "a letter that leaves the outbox undelivered comes back with its own summary in the notice and the failed file, an encrypted one says only that it was encrypted, and the notice wakes the sender only if the letter would have woken its reader",
  [
    Schema.Literals(["expired", "refused"]),
    Schema.Struct({
      encrypt: Schema.Boolean,
      quiet: Schema.optionalKey(Schema.Literal(true)),
      summary: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^[a-z]{4,9} [a-z]{4,9}$/u))
      ),
    }),
  ],
  ([end, options]) =>
    Effect.gen(function* undelivered() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const notices: (Inbound | InboundRecord)[] = [];

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), (inbound) =>
            Effect.sync(() => {
              notices.push(inbound);
            })
          )
          .pipe(
            Effect.provideService(OutboxTiming, {
              ...QUIET_TICKS,
              tickCapMs: 40,
              tickMs: 20,
            })
          );

        wire.mode = "down";

        const sent = yield* ratking.send("peer", "PRIVATE-BODY", options).pipe(
          Effect.flip,
          Effect.provideService(OutboxTiming, {
            ...QUIET_TICKS,
            ttlMs: end === "expired" ? 0 : 7_200_000,
          })
        );

        expect(sent._tag).toBe("Queued");

        if (end === "refused") {
          wire.mode = "refuse";
        }

        yield* awaitTrue(() => notices.length > 0);

        const { encrypt, quiet, summary } = options;
        const directory = `${state}/outbox-failed/${provisionLabel(ME)}`;
        const [file] = yield* fs.readDirectory(directory);
        const saved = yield* fs.readFileString(`${directory}/${file}`);
        const [notice] = notices;

        const shown =
          notice !== undefined && "body" in notice
            ? [notice.body, Option.getOrElse(notice.summary, () => "")]
            : [];

        expect(notices).toMatchObject([
          { cc: false, kind: "message", noReply: true },
        ]);
        expect(
          notices.map((inbound) =>
            "record" in inbound
              ? []
              : Verdicts.$is("Now")(
                  attend(inbound, {}, 0, undefined, Option.none())
                )
          )
        ).toEqual([quiet !== true]);
        expect(shown).toHaveLength(2);

        for (const text of [...shown, saved]) {
          expect(text).not.toContain("PRIVATE-BODY");
          expect(text.includes("encrypted")).toBe(encrypt);

          if (summary !== undefined) {
            expect(text.includes(summary)).toBe(!encrypt);
          }
        }
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

it.live(
  "an ask during an outage parks with its ask wake and stays open, while the reader is still retrying",
  () =>
    Effect.gen(function* ask() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      wire.mode = "down";

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts({ reads: true }), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        const asked = yield* ratking
          .ask("peer", "are you there?")
          .pipe(Effect.flip);

        expect(asked._tag).toBe("Queued");

        const id = Predicate.isTagged(asked, "Queued") ? asked.id : "";

        expect(yield* parkedIds(state)).toEqual([id]);
        expect(
          (yield* ratking.pending).some((entry) => entry.outbound?.id === id)
        ).toBe(true);

        wire.mode = "up";
        yield* ratking.flush;

        expect(wire.admitted).toEqual([
          expect.objectContaining({ id, wakeReason: "ask" }),
        ]);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "the Pi tool says queued, not NOT DELIVERED, and status and pending show the outbox count and oldest age",
  () =>
    Effect.gen(function* tool() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "down";

        const sent = yield* runAction("ratking", 600, {
          action: "send",
          message: "hello",
          summary: "hello",
          to: "peer",
        });

        expect(sent.isError).toBe(false);
        expect(sent.text).toContain(QUEUED_LINE);
        expect(sent.text).not.toContain("NOT DELIVERED");

        const status = yield* runAction("ratking", 600, { action: "status" });
        const pending = yield* runAction("ratking", 600, { action: "pending" });

        for (const result of [status, pending]) {
          expect(result.text).toMatch(/📮 outbox: 1 queued, oldest \d+s/u);
        }
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "a send that parks gives up its attempts after QUEUE_TRIES, not the full admission budget",
  () =>
    Effect.gen(function* tries() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      let attempts = 0;
      const { http: inner, wire } = flakyMailbox();

      const http = HttpClient.make((request) => {
        if (request.url.endsWith("sh.mschf.ratking.mailbox.send")) {
          attempts += 1;
        }

        return inner.execute(request);
      });

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "lose";

        const sent = yield* sendId("tries");

        expect(sent.queued).toBe(true);
        expect(attempts).toBe(QUEUE_TRIES);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "when the outbox cannot be written, an unconfirmed send is a loud NOT DELIVERED: Uncertain, never queued, and status says the outbox is unreadable",
  () =>
    Effect.gen(function* unwritable() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* fs.writeFileString(`${state}/outbox`, "not a directory");

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "down";

        const failure = yield* ratking.send("peer", "hello").pipe(Effect.flip);

        expect([failure._tag, "code" in failure ? failure.code : ""]).toEqual([
          "NotDelivered",
          "Uncertain",
        ]);
        expect(wire.sends).toBe(ADMISSION_TRIES);

        const status = yield* runAction("ratking", 600, { action: "status" });

        expect(status.text).toContain("📮 outbox unreadable");
        expect(status.text).not.toContain(QUEUED_LINE);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);

it.live(
  "a send the mailbox rejected never replays, even when its outbox file cannot be removed",
  () =>
    Effect.gen(function* rejected() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();
      const queue = `${state}/outbox/${provisionLabel(ME)}`;

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "refuse";
        wire.onSend = fs.chmod(queue, 0o500).pipe(Effect.orDie);

        const failure = yield* ratking.send("peer", "hello").pipe(Effect.flip);

        yield* fs.chmod(queue, 0o700);
        wire.onSend = Effect.void;

        expect([failure._tag, "code" in failure ? failure.code : ""]).toEqual([
          "NotDelivered",
          "Rejected",
        ]);

        const before = wire.sends;

        wire.mode = "up";
        yield* ratking.flush;
        yield* ratking.flush;

        expect(wire.sends).toBe(before);
        expect(wire.admitted).toEqual([]);
        expect(yield* parkedIds(state)).toEqual([]);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "repeated sends during an outage replay the parked backlog at most once per flush floor, not once per send",
  () =>
    Effect.gen(function* gated() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const { http, wire } = flakyMailbox();

      yield* Effect.gen(function* drive() {
        const ratking = yield* RatKing;

        yield* ratking
          .run(facts(), () => Effect.void)
          .pipe(Effect.provideService(OutboxTiming, QUIET_TICKS));

        wire.mode = "down";

        const timing = { ...QUIET_TICKS, flushFloorMs: 600_000 };
        const ids: string[] = [];

        for (let index = 0; index < 6; index += 1) {
          const sent = yield* sendId(`burst ${index}`).pipe(
            Effect.provideService(OutboxTiming, timing)
          );

          expect(sent.queued).toBe(true);
          ids.push(sent.id);
        }

        expect(wire.sends).toBeLessThanOrEqual(QUEUE_TRIES + 1);
        expect(yield* parkedIds(state)).toEqual(ids);

        wire.mode = "up";
        yield* ratking.flush;

        expect(admittedIds(wire)).toEqual(ids);
      }).pipe(withPeer, Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);
