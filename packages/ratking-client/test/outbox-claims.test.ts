import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { SendOutcomes } from "@rat-king/mailbox-client";
import { Clock, Effect, FileSystem, Path, Random, Schema } from "effect";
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

const accepting = (submits: string[]) => (entry: Outbox.OutboxEntryValue) =>
  Effect.gen(function* accept() {
    yield* Effect.sleep(yield* Random.nextIntBetween(0, 15));
    submits.push(entry.messageId);

    const { receipt } = yield* Schema.decodeUnknownEffect(Send.Output)({
      receipt: {
        message: { messageId: entry.messageId, senderDid: SENDER },
        recipientDid: entry.envelope.aad.recipientDid,
        seq: submits.length,
        state: "accepted",
      },
    }).pipe(Effect.orDie);

    return SendOutcomes.Accepted({ receipt });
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
