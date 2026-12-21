import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { MailboxClientError, SendOutcomes } from "@rat-king/mailbox-client";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Random,
  Result,
  Schema,
} from "effect";
import type { PlatformError } from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import * as Outbox from "../src/outbox.ts";

const SENDER = "did:web:sender.invalid";

const ID_CHARS = "abcdefghijklmnop";

const idOf = (index: number) => `222222222222${ID_CHARS[index] ?? "z"}`;

const parked = (paths: Outbox.OutboxPaths, count: number) =>
  Effect.gen(function* writeParked() {
    const now = yield* Clock.currentTimeMillis;
    const ids = Array.from({ length: count }, (_, index) => idOf(index));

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
