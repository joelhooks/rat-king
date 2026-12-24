import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { MailboxClientError, SendOutcomes } from "@rat-king/mailbox-client";
import {
  Clock,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Metric,
  Option,
  Path,
  Random,
  Result,
  Schema,
} from "effect";
import { systemError } from "effect/PlatformError";
import type { PlatformError } from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { tid } from "../../mailbox-client/src/tid.ts";
import { outboxNotices } from "../src/outbox-view.ts";
import * as Outbox from "../src/outbox.ts";
import { readReceipts, recordReceipt } from "../src/receipt-ledger.ts";

const SENDER = "did:web:sender.invalid";

let batch = 0;

const parked = (paths: Outbox.OutboxPaths, count: number) =>
  Effect.gen(function* writeParked() {
    const now = yield* Clock.currentTimeMillis;
    batch += 1;
    const ids = Array.from({ length: count }, (_, index) => tid(batch, index));

    for (const [index, id] of ids.entries()) {
      const envelope = yield* Schema.decodeUnknownEffect(
        Defs.EncryptedEnvelope
      )({
        aad: {
          messageId: id,
          recipientDid: "did:web:peer.invalid",
          recipientKeyId: "did:web:peer.invalid#encryption",
          senderDid: SENDER,
        },
        ciphertext: { $bytes: "AQ==" },
        enc: { $bytes: "AQ==" },
        suite: { aeadId: 0, kdfId: 0, kemId: 0 },
        version: 1,
      });

      yield* Outbox.enqueue(
        paths,
        {
          deliverBy: now + 3_600_000,
          envelope,
          from: "tester",
          heldUntil: 0,
          intent: { wakeReason: "to", woke: true },
          messageId: id,
          queuedAt: now + index,
          reason: "parked",
          senderDid: SENDER,
          to: "peer",
          version: 1,
        },
        0
      );
    }

    return ids;
  });

const acceptedFor = (entry: Outbox.OutboxEntryValue, seq: number) =>
  Schema.decodeUnknownEffect(Send.Output)({
    receipt: {
      message: { messageId: entry.messageId, senderDid: SENDER },
      recipientDid: entry.envelope.aad.recipientDid,
      seq,
      state: "accepted",
    },
  }).pipe(
    Effect.orDie,
    Effect.map(({ receipt }) => SendOutcomes.Accepted({ receipt }))
  );

const accepting = (submits: string[]) => (entry: Outbox.OutboxEntryValue) =>
  Effect.gen(function* accept() {
    yield* Effect.sleep(yield* Random.nextIntBetween(0, 15));
    submits.push(entry.messageId);

    return yield* acceptedFor(entry, submits.length);
  });

const standalone = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>
) =>
  Effect.gen(function* standaloneEffect() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    return () =>
      Effect.orDie(effect).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path)
      );
  });

const pathsIn = Effect.gen(function* pathsIn() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return Outbox.outboxPaths(
    path,
    yield* fs.makeTempDirectoryScoped(),
    "tester"
  );
});

it.live.prop(
  "summary counts queued and claimed files but takes age only from valid contents",
  [Schema.Int.check(Schema.isBetween({ maximum: 16, minimum: 1 }))],
  ([count]) =>
    Effect.gen(function* summaryProof() {
      const paths = yield* pathsIn;
      const fs = yield* FileSystem.FileSystem;
      yield* parked(paths, count);

      const listed = yield* Outbox.list(paths);
      const times: number[] = [];

      for (const [index, { entry, file }] of listed.entries()) {
        if (index % 3 === 0) {
          yield* fs.writeFileString(file, "{");
        } else if (Result.isSuccess(entry)) {
          times.push(entry.success.queuedAt);
        }

        if (index % 2 === 1) {
          yield* fs.rename(file, `${file}.inflight.123.456`);
        }
      }

      const summary = yield* Outbox.summarize(paths);
      expect(summary.queued).toBe(count);
      expect(summary.oldestAt).toEqual(Option.fromNullishOr(times[0]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.live.prop(
  "processes flushing one outbox at once submit every parked message exactly once and leave nothing behind",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
    Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 2 })),
  ],
  ([count, processes]) =>
    Effect.gen(function* concurrentFlush() {
      const paths = yield* pathsIn;
      const ids = yield* parked(paths, count);
      const submits: string[] = [];

      const reports = yield* Effect.all(
        Array.from({ length: processes }, (_, index) =>
          Outbox.flush(
            paths,
            SENDER,
            { alive: () => true, pid: 1000 + index },
            accepting(submits)
          )
        ),
        { concurrency: "unbounded" }
      );

      expect(submits.toSorted()).toEqual(ids);
      expect(
        reports
          .flatMap((report) => report.delivered.map((entry) => entry.messageId))
          .toSorted()
      ).toEqual(ids);
      expect(yield* Outbox.count(paths)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 }, timeout: 60_000 }
);

const claimant = { alive: () => true, pid: 1 };

const refused = (error: string) =>
  Effect.succeed(
    SendOutcomes.Rejected({
      error: new MailboxClientError({ error, reason: "refused", status: 409 }),
    })
  );

const parkedHead = (paths: Outbox.OutboxPaths, count: number) =>
  Effect.gen(function* loadHead() {
    yield* parked(paths, count);
    const [first] = yield* Outbox.list(paths);

    if (first === undefined) {
      return yield* Effect.die("missing entry");
    }

    const entry = Result.getOrThrow(first.entry);

    return { entry, file: first.file, id: entry.messageId };
  });

it.effect.prop(
  "delivery follows a queue rename missed during listing or reading into a claim, acceptance or refusal",
  [Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 }))],
  ([count]) =>
    Effect.gen(function* movingDelivery() {
      const fs = yield* FileSystem.FileSystem;

      for (const move of ["claim", "accept", "reject"] as const) {
        const paths = yield* pathsIn;
        const { entry, file: queuedFile, id } = yield* parkedHead(paths, count);
        const lookup = Outbox.delivery(paths.state, entry.from, id);

        const queued = {
          deliverBy: DateTime.formatIso(DateTime.makeUnsafe(entry.deliverBy)),
          id,
          state: "queued",
        };

        expect(yield* lookup).toEqual(queued);

        const transition =
          move === "claim"
            ? fs.rename(queuedFile, `${queuedFile}.inflight.123.456`)
            : Outbox.flush(paths, SENDER, claimant, (item) =>
                move === "accept"
                  ? acceptedFor(item, 1)
                  : refused("UnknownName")
              ).pipe(Effect.asVoid, Effect.orDie);

        let moved = false;
        let missed = false;

        const observed = yield* lookup.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              if (directory !== paths.queue || missed) {
                return fs.readDirectory(directory, options);
              }

              missed = true;

              return fs
                .readDirectory(directory, options)
                .pipe(
                  Effect.map((files) =>
                    files.filter((name) => !name.includes(id))
                  )
                );
            },
            readFileString: (file, encoding) => {
              if (file !== queuedFile || moved) {
                return fs.readFileString(file, encoding);
              }

              moved = true;

              return transition.pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.andThen(fs.readFileString(file, encoding))
              );
            },
          })
        );

        expect(missed).toBe(true);
        expect(observed).toEqual(
          {
            accept: { id, state: "delivered" },
            claim: queued,
            reject: {
              code: "Rejected",
              id,
              reason: "UnknownName (409): refused",
              state: "failed",
            },
          }[move]
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "delivery reports unreadable stores and corrupt matching records rather than unknown",
  [Schema.Boolean],
  ([corrupt]) =>
    Effect.gen(function* unreadableDelivery() {
      const fs = yield* FileSystem.FileSystem;

      for (const store of ["queue", "ledger", "failed"] as const) {
        const paths = yield* pathsIn;
        const { file: queuedFile, id } = yield* parkedHead(paths, 1);

        const directory =
          store === "ledger" ? `${paths.state}/receipts` : paths[store];

        const path = yield* Path.Path;

        const file =
          store === "ledger" ? "0-0.jsonl" : path.basename(queuedFile);

        if (corrupt) {
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(
            path.join(directory, file),
            `{"id":"${id}","body":"PRIVATE"`
          );
        } else {
          if (store === "queue") {
            yield* fs.rename(directory, `${directory}-hidden`);
          }

          yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
          yield* fs.writeFileString(directory, "unreadable");
        }

        const failure = yield* Outbox.delivery(paths.state, "tester", id).pipe(
          Effect.flip
        );

        expect(failure.reason).toContain(store);
        expect(failure.reason).not.toContain("PRIVATE");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const full = Effect.fail(
  systemError(
    Schema.TaggedStruct("Unknown", {
      cause: Schema.Struct({ code: Schema.String }),
      method: Schema.String,
      module: Schema.String,
    }).make({
      cause: { code: "ENOSPC" },
      method: "write",
      module: "FileSystem",
    })
  )
);

it.effect.prop(
  "a lease mismatch stalls the head and preserves every sealed message in order until admission",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 2 }))],
  ([count]) =>
    Effect.gen(function* retryLease() {
      const paths = yield* pathsIn;
      const ids = yield* parked(paths, count);

      const before = (yield* Outbox.list(paths)).map(
        ({ entry }) => Result.getOrThrow(entry).envelope
      );

      const attempts: string[] = [];

      const first = yield* Outbox.flush(paths, SENDER, claimant, (entry) => {
        attempts.push(entry.messageId);

        return refused("LeaseMismatch");
      });

      expect(first.failed).toEqual([]);
      expect(first.remaining).toBe(count);
      expect(Option.isSome(first.stalled)).toBe(true);
      expect(attempts).toEqual([ids[0]]);

      const delivered: string[] = [];

      const retry = Outbox.flush(paths, SENDER, claimant, (entry) => {
        delivered.push(entry.messageId);

        return acceptedFor(entry, delivered.length);
      });

      expect((yield* retry).delivered.map((entry) => entry.envelope)).toEqual(
        before
      );
      expect((yield* retry).remaining).toBe(0);
      expect(delivered).toEqual(ids);
      expect((yield* Outbox.summarize(paths)).failed).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a lease mismatch expires once at the original deadline and names the lease",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))],
  ([attempts]) =>
    Effect.gen(function* leaseExpiry() {
      const paths = yield* pathsIn;
      const ids = yield* parked(paths, 2);

      const flush = Outbox.flush(paths, SENDER, claimant, () =>
        refused("LeaseMismatch")
      );

      yield* TestClock.adjust("59 minutes");

      for (let n = 0; n < attempts; n += 1) {
        expect((yield* flush).remaining).toBe(ids.length);
      }

      yield* TestClock.adjust("1 minute");
      const expired = yield* flush;
      expect(expired.failed).toMatchObject(
        ids.map((messageId) => ({ code: "Uncertain", messageId }))
      );

      for (const failure of expired.failed) {
        expect(failure.reason).toMatch(/lease/iu);
      }

      expect((yield* flush).failed).toEqual([]);
      expect((yield* Outbox.summarize(paths)).failed).toBe(ids.length);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "a later outage replaces a lease mismatch in the expiry notice",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))],
  ([attempts]) =>
    Effect.gen(function* outageExpiry() {
      const paths = yield* pathsIn;
      yield* parked(paths, 1);
      yield* Outbox.flush(paths, SENDER, claimant, () =>
        refused("LeaseMismatch")
      );

      const outage = Outbox.flush(paths, SENDER, claimant, () =>
        Effect.succeed(
          SendOutcomes.Uncertain({
            error: new MailboxClientError({ reason: "connect refused" }),
          })
        )
      );

      for (let n = 0; n < attempts; n += 1) {
        yield* outage;
      }

      yield* TestClock.adjust("61 minutes");
      const [failure] = (yield* outage).failed;
      expect(failure?.reason).toContain("connect refused");
      expect(failure?.reason).not.toMatch(/lease/iu);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "other refusals fail immediately with a notice even on the same HTTP status",
  [Schema.Literals(["Conflict", "InvalidSignature", "UnknownName", "Retired"])],
  ([code]) =>
    Effect.gen(function* permanentRefusal() {
      const paths = yield* pathsIn;
      const [id] = yield* parked(paths, 1);

      const report = yield* Outbox.flush(paths, SENDER, claimant, () =>
        refused(code)
      );

      expect(report.failed).toMatchObject([
        { code: "Rejected", messageId: id },
      ]);
      expect(outboxNotices(report).join(" ")).toContain(code);
      expect(yield* Outbox.count(paths)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a failed expiry, rejection or quarantine write keeps just that entry for retry and never starves the next send",
  [
    Schema.Literals(["expired", "rejected", "unreadable"]),
    Schema.Literals(["directory", "write", "rename"]),
  ],
  ([kind, step]) =>
    Effect.gen(function* isolateFailure() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const [id, next] = yield* parked(paths, 2);

      const first = Option.getOrThrow(
        Option.fromNullishOr((yield* Outbox.list(paths))[0])
      );

      if (kind === "unreadable") {
        yield* fs.writeFileString(first.file, "{");
      } else if (kind === "expired") {
        yield* Outbox.writeEntry(first.file, {
          ...Result.getOrThrow(first.entry),
          deliverBy: 0,
        });
      }

      const disk: FileSystem.FileSystem = {
        ...fs,
        makeDirectory: (directory, options) =>
          step === "directory" && directory === paths.failed
            ? full
            : fs.makeDirectory(directory, options),
        rename: (from, to) =>
          step === "rename" &&
          to.startsWith(paths.failed) &&
          (kind !== "unreadable" || to.endsWith(".unreadable"))
            ? full
            : fs.rename(from, to),
        writeFileString: (file, text, options) =>
          step === "write" && file.startsWith(paths.failed)
            ? full
            : fs.writeFileString(file, text, options),
      };

      const submits: string[] = [];

      const flush = Outbox.flush(paths, SENDER, claimant, (entry) => {
        submits.push(entry.messageId);

        return entry.messageId === id
          ? Effect.succeed(
              SendOutcomes.Rejected({
                error: new MailboxClientError({
                  reason: "refused",
                  status: 403,
                }),
              })
            )
          : acceptedFor(entry, 1);
      });

      const report = yield* flush.pipe(
        Effect.provideService(FileSystem.FileSystem, disk)
      );

      expect(report.delivered.map((entry) => entry.messageId)).toEqual([next]);
      expect(report.failed).toEqual([]);
      expect(report.remaining).toBe(1);
      expect(submits).toEqual(kind === "rejected" ? [id, next] : [next]);
      expect((yield* Outbox.list(paths)).map(({ file }) => file)).toEqual([
        first.file,
      ]);
      expect((yield* Outbox.summarize(paths)).failed).toBe(0);
      yield* TestClock.adjust("1 second");
      const recovered = yield* flush;
      expect(recovered.failed).toHaveLength(1);
      expect(recovered.delivered).toEqual([]);
      expect(yield* Outbox.count(paths)).toBe(0);
      expect((yield* Outbox.summarize(paths)).failed).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 30_000 }
);

it.effect.prop(
  "delivery is read-only, scoped to sender and prefers pending or recorded acceptance over failure",
  [Schema.Boolean],
  ([pending]) =>
    Effect.gen(function* acceptedDelivery() {
      const paths = yield* pathsIn;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* parkedHead(paths, 1);
      const { entry, id } = first;

      const receipt = {
        acceptedAt: 0,
        ackedAt: "unknown",
        from: entry.from,
        id,
        recipientGeneration: "unknown",
        senderSession: "test",
        seq: 1,
        to: entry.to,
      } as const;

      yield* fs.makeDirectory(paths.failed, { recursive: true });
      yield* fs.writeFileString(
        path.join(paths.failed, path.basename(first.file)),
        JSON.stringify({
          code: "Uncertain",
          failedAt: 0,
          from: entry.from,
          messageId: id,
          queuedAt: 0,
          reason: "timeout",
          recipientDid: entry.envelope.aad.recipientDid,
          to: entry.to,
        })
      );

      if (pending) {
        yield* Outbox.deferReceipt(first.file, entry, receipt);
      } else {
        expect(yield* recordReceipt(paths.state, receipt)).toBe(true);
      }

      yield* TestClock.adjust("20 days");
      const original = yield* fs.readFileString(first.file);

      for (let n = 0; n < 2; n += 1) {
        expect(yield* Outbox.delivery(paths.state, "tester", id)).toEqual({
          id,
          state: "delivered",
        });
        expect(yield* Outbox.delivery(paths.state, "another", id)).toEqual({
          id,
          state: "unknown",
        });
      }

      expect(yield* fs.readFileString(first.file)).toBe(original);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const firstReceipt = (paths: Outbox.OutboxPaths, session: string) =>
  Effect.gen(function* defer() {
    const [first] = yield* Outbox.list(paths);

    if (first === undefined) {
      return yield* Effect.die("Missing fixture entry");
    }

    const entry = Result.getOrThrow(first.entry);
    yield* Outbox.deferReceipt(first.file, entry, {
      acceptedAt: 0,
      ackedAt: 12,
      from: entry.from,
      id: entry.messageId,
      recipientGeneration: 4,
      senderSession: session,
      seq: 1,
      to: entry.to,
    });

    return first.file;
  });

it.effect.prop(
  "interrupting receipt cleanup leaves accepted mail visible only as repair work until the claim expires, never as a new submission",
  [
    Schema.Int.check(
      Schema.isBetween({ maximum: Outbox.IN_FLIGHT_MS, minimum: 0 })
    ),
  ],
  ([delay]) =>
    Effect.gen(function* interruptedRepair() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const { id } = yield* parkedHead(paths, 1);
      const file = yield* firstReceipt(paths, "original");

      const interrupted = yield* Outbox.repairReceipts(paths, claimant).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            target.startsWith(`${file}.inflight.`)
              ? Effect.interrupt
              : fs.remove(target, options),
        }),
        Effect.exit
      );

      expect(Exit.hasInterrupts(interrupted)).toBe(true);

      const receipts = readReceipts(paths.state, { from: "tester" });

      expect(yield* receipts).toContainEqual(
        expect.objectContaining({ id, senderSession: "original" })
      );

      const flush = Outbox.flush(paths, SENDER, claimant, () =>
        Effect.die("accepted mail must not be submitted again")
      );

      yield* TestClock.adjust(delay);
      yield* flush;

      expect(yield* Outbox.hasWork(paths)).toBe(true);
      expect(yield* Outbox.count(paths)).toBe(0);
      expect(yield* Outbox.summarize(paths)).toMatchObject({
        queued: 0,
        receiptRepairs: 1,
      });
      expect(yield* Outbox.delivery(paths.state, "tester", id)).toMatchObject({
        state: "delivered",
      });

      yield* TestClock.adjust(Outbox.IN_FLIGHT_MS - delay + 1);
      yield* flush;
      yield* flush;

      expect(yield* fs.readDirectory(paths.queue)).toEqual([]);
      expect(yield* receipts).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "when both writes fail, a rename preserves acceptance past expiry; with no writable marker expiry cannot imply non-delivery",
  [Schema.Boolean, Schema.Boolean],
  ([renameFails, direct]) =>
    Effect.gen(function* fullVolume() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const [id] = yield* parked(paths, 1);

      const disk: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          file.startsWith(`${paths.state}/receipts/`)
            ? full
            : fs.open(file, options),
        rename: (from, to) =>
          renameFails && to.includes(".accepted.") ? full : fs.rename(from, to),
        writeFileString: () => full,
      };

      const before = yield* Metric.value(Outbox.repairAlarms);

      if (direct) {
        yield* firstReceipt(paths, "unknown").pipe(
          Effect.provideService(FileSystem.FileSystem, disk)
        );
      } else {
        const first = yield* Outbox.flush(paths, SENDER, claimant, (entry) =>
          acceptedFor(entry, 1)
        ).pipe(Effect.provideService(FileSystem.FileSystem, disk));

        expect(first.delivered.map((entry) => entry.messageId)).toEqual([id]);
        expect(first.remaining).toBe(1);
      }

      if (renameFails) {
        yield* Effect.repeat(
          firstReceipt(paths, "unknown").pipe(
            Effect.provideService(FileSystem.FileSystem, disk)
          ),
          { times: 4 }
        );
      }

      expect(yield* Outbox.hasWork(paths)).toBe(true);
      yield* TestClock.adjust("3 hours");

      const report = yield* Outbox.flush(paths, SENDER, claimant, () =>
        Effect.die("accepted mail must not be submitted again")
      );

      expect(yield* Outbox.count(paths)).toBe(0);

      if (renameFails) {
        expect((yield* Metric.value(Outbox.repairAlarms)).count).toBe(
          before.count + 1
        );
        expect(outboxNotices(report).join(" ")).toContain(
          "DELIVERY UNCONFIRMED"
        );
        expect(outboxNotices(report).join(" ")).not.toContain("NOT DELIVERED");
      } else {
        expect(report.failed).toEqual([]);
        expect(yield* readReceipts(paths.state, { from: "tester" })).toEqual([
          expect.objectContaining({
            ackedAt: direct ? 12 : "unknown",
            id,
            recipientGeneration: direct ? 4 : "unknown",
            seq: 1,
          }),
        ]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 30_000 }
);

it.effect.prop(
  "a stuck receipt alarms once across repeated repairs without losing a claim or stopping later mail when release fails",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 2 }))],
  ([count]) =>
    Effect.gen(function* stuck() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const ids = yield* parked(paths, count);
      const file = yield* firstReceipt(paths, "x".repeat(4096));
      yield* TestClock.adjust("6 minutes");
      const before = yield* Metric.value(Outbox.repairAlarms);

      yield* Effect.repeat(Outbox.repairReceipts(paths, claimant), {
        times: 4,
      });

      const report = yield* Outbox.flush(paths, SENDER, claimant, (entry) =>
        acceptedFor(entry, 1)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) => (to === file ? full : fs.rename(from, to)),
        })
      );

      expect((yield* Metric.value(Outbox.repairAlarms)).count).toBe(
        before.count + 1
      );
      expect(report.delivered.map((item) => item.messageId)).toEqual(
        ids.slice(1)
      );
      expect(report.remaining).toBe(1);
      expect(report.failed).toEqual([]);
      expect(yield* Outbox.summarize(paths)).toMatchObject({
        queued: 0,
        receiptRepairs: 1,
      });
      yield* TestClock.adjust("3 minutes");
      yield* Outbox.reclaimStale(paths, claimant);
      expect((yield* Outbox.list(paths)).map((item) => item.file)).toEqual([
        file,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 30_000 }
);

const Owner = Schema.Literals(["dead", "live-fresh", "live-stale"]);

it.live.prop(
  "a claim left by a dead process or held past the in-flight window is reclaimed and delivered; a fresh claim by a live process is left alone",
  [Owner],
  ([owner]) =>
    Effect.gen(function* reclaim() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const [id] = yield* parked(paths, 1);
      const [name] = yield* fs.readDirectory(paths.queue);
      const now = yield* Clock.currentTimeMillis;

      const claimedAt =
        owner === "live-stale" ? now - Outbox.IN_FLIGHT_MS - 1000 : now;

      yield* fs.rename(
        `${paths.queue}/${name ?? ""}`,
        `${paths.queue}/${name ?? ""}.inflight.77.${claimedAt}`
      );

      const submits: string[] = [];

      yield* Outbox.flush(
        paths,
        SENDER,
        {
          alive: (pid) => pid === 1 || (pid === 77 && owner !== "dead"),
          pid: 1,
        },
        accepting(submits)
      );

      expect(submits).toEqual(owner === "live-fresh" ? [] : [id]);
      expect(yield* Outbox.count(paths)).toBe(owner === "live-fresh" ? 1 : 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 30_000 }
);

it.live(
  "a flusher whose read of an entry fails because another process holds the claim never retires it; after the owner returns it from an uncertain submit, it delivers exactly once",
  () =>
    Effect.gen(function* interleaved() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const [id] = yield* parked(paths, 1);
      const submits: string[] = [];
      let raced = false;
      let base = "";
      let read: Result.Result<string, PlatformError> = Result.succeed("");

      const uncertain =
        (seen: (result: Result.Result<string, PlatformError>) => void) =>
        (entry: Outbox.OutboxEntryValue) =>
          Effect.gen(function* ownerSubmit() {
            submits.push(entry.messageId);
            seen(yield* fs.readFileString(base).pipe(Effect.result));

            return SendOutcomes.Uncertain({
              error: new MailboxClientError({ reason: "lost response" }),
            });
          });

      const owner = yield* standalone(
        Effect.suspend(() =>
          Outbox.flush(
            paths,
            SENDER,
            { alive: () => true, pid: 1 },
            uncertain((seen) => {
              read = seen;
            })
          )
        )
      );

      const racing: typeof fs = {
        ...fs,
        readFileString: (file, encoding) =>
          raced || file.includes(".inflight.")
            ? fs.readFileString(file, encoding)
            : Effect.gen(function* racedRead() {
                raced = true;
                base = file;
                yield* owner();

                return Result.isFailure(read)
                  ? yield* Effect.fail(read.failure)
                  : read.success;
              }),
      };

      const report = yield* Outbox.flush(
        paths,
        SENDER,
        { alive: () => true, pid: 2 },
        accepting(submits)
      ).pipe(Effect.provideService(FileSystem.FileSystem, racing));

      expect(raced).toBe(true);
      expect(submits).toEqual([id, id]);
      expect(report.delivered.map((entry) => entry.messageId)).toEqual([id]);
      expect(report.failed).toEqual([]);
      expect(yield* Outbox.count(paths)).toBe(0);
      expect(yield* fs.exists(paths.failed)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live.prop(
  "an entry unreadable under the flusher's own claim is moved aside for review with a failure record, never deleted and never submitted",
  [Schema.String.check(Schema.isPattern(/^[ -~]*$/u))],
  ([garbage]) =>
    Effect.gen(function* unreadable() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* pathsIn;
      const submits: string[] = [];
      const content = `{${garbage}`;

      yield* fs.makeDirectory(paths.queue, { recursive: true });
      yield* fs.writeFileString(`${paths.queue}/0000-garbage.json`, content);

      const report = yield* Outbox.flush(
        paths,
        SENDER,
        { alive: () => true, pid: 1 },
        accepting(submits)
      );

      expect(submits).toEqual([]);
      expect(report.failed.map((failed) => failed.code)).toEqual([
        "NotAttempted",
      ]);
      expect(yield* Outbox.count(paths)).toBe(0);
      const kept = `${paths.failed}/0000-garbage.json.unreadable`;

      expect(yield* fs.exists(kept)).toBe(true);
      expect(yield* fs.readFileString(kept)).toBe(content);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 30_000 }
);

it.effect(
  "a live owner slower than the in-flight window loses its claim to a second flusher, and a mailbox that dedupes like the server shows the recipient one message",
  () =>
    Effect.gen(function* slowOwner() {
      const paths = yield* pathsIn;
      const [id] = yield* parked(paths, 1);
      const inbox = new Set<string>();
      let submits = 0;

      const server = (entry: Outbox.OutboxEntryValue) =>
        Effect.gen(function* serve() {
          submits += 1;
          inbox.add(entry.messageId);

          return yield* acceptedFor(entry, inbox.size);
        });

      const second = yield* standalone(
        Outbox.flush(paths, SENDER, { alive: () => true, pid: 2 }, server)
      );

      const slow = (entry: Outbox.OutboxEntryValue) =>
        Effect.gen(function* slowSubmit() {
          yield* TestClock.adjust(Outbox.IN_FLIGHT_MS + 1000);
          yield* second();

          return yield* server(entry);
        });

      yield* Outbox.flush(paths, SENDER, { alive: () => true, pid: 1 }, slow);

      expect(submits).toBe(2);
      expect([...inbox]).toEqual([id]);
      expect(yield* Outbox.count(paths)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
