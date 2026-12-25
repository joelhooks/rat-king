// @effect-diagnostics nodeBuiltinImport:off -- The property saves and reopens a real SQLite file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import { DateTime, Effect, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { staticResolver } from "../src/auth.ts";
import { Caller, handlersLayer } from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import { tid } from "../src/tid.ts";
import { documents, testStoreFor, unleasedSender } from "./helpers.ts";
import { epoch, integer } from "./mailbox-rule-inputs.ts";

const folder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(path.join(tmpdir(), "restored-"))),
  (created) =>
    Effect.sync(() => {
      rmSync(created, { force: true, recursive: true });
    })
);

it.effect.prop(
  "a burst in one millisecond and a backward clock keep a single ordered chain in SQLite",
  [epoch, integer(1001, 1250), integer(1, 120_000)],
  ([now, size, jump]) =>
    Effect.gen(function* burst() {
      const storage = yield* testStoreFor(recipientDid);
      const store = yield* MailboxStore.pipe(Effect.provide(storage.layer));

      const rows = yield* store.transaction((tx) => {
        for (let index = 0; index <= size; index += 1) {
          tx.append({
            $type: "sh.mschf.ratking.attention.receipt",
            operation: "putStatus",
            ...tx.nextPosition(index === size ? now - jump : now),
          });
        }

        return tx.events(0, tx.watermark(), size + 2);
      });

      expect(rows).toHaveLength(size + 1);

      for (const [index, row] of rows.entries()) {
        expect(row.seq).toBe(now + index);
        expect(row.previousSeq).toBe(index === 0 ? 0 : now + index - 1);
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 4 } }
);

const letterIds = (events: readonly unknown[]) =>
  events.flatMap((event) =>
    Schema.is(Defs.MessageEvent)(event) ? [event.envelope.aad.messageId] : []
  );

it.effect.prop(
  "a saved cursor sees each letter after a restore once the clock passes the lost positions",
  [integer(0, 4), integer(1, 4), integer(1, 8)],
  ([kept, lost, fresh]) =>
    Effect.gen(function* restoredStore() {
      const sample = yield* sealed();

      const docs = yield* documents(
        sample.keys.sender.publicKey,
        sample.keys.recipient.publicKey
      );

      const saved = path.join(yield* folder, "saved.sqlite");
      const now = 1_790_000_000_000;
      yield* TestClock.setTime(now);
      let serial = 0;

      const open = Effect.fn("Test.open")(function* open(file?: string) {
        const { layer, sql } = yield* testStoreFor(recipientDid, file);

        const handlers = (did: string) =>
          MailboxHandlers.pipe(
            Effect.provide(
              handlersLayer.pipe(
                Layer.provide(unleasedSender),
                Layer.provide(layer),
                Layer.provide(staticResolver(docs)),
                Layer.provide(Layer.succeed(Caller, { did }))
              )
            )
          );

        const sender = yield* handlers(senderDid);
        const recipient = yield* handlers(recipientDid);

        return {
          acquire: recipient.acquireLease(
            yield* Schema.decodeUnknownEffect(Acquire.Input)({
              did: recipientDid,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: "reader",
              },
            })
          ),
          poll: (afterSeq: number) =>
            Schema.decodeUnknownEffect(List.Params)({
              afterSeq,
              limit: 100,
              recipientDid,
            }).pipe(Effect.flatMap(recipient.list)),
          send: Effect.gen(function* send() {
            serial += 1;
            const messageId = tid(now + serial, 0);

            const envelope = yield* Schema.decodeUnknownEffect(
              Schema.toType(Defs.EncryptedEnvelope)
            )({
              ...sample.envelope,
              aad: { ...sample.envelope.aad, messageId },
            });

            yield* sender.send({ envelope });

            return messageId;
          }),
          sql,
        };
      });

      const before = yield* open();
      yield* Effect.replicateEffect(before.send, kept);
      before.sql.exec("VACUUM INTO ?", saved);
      yield* Effect.replicateEffect(before.send, lost);
      let position = (yield* before.poll(0)).throughSeq;

      yield* TestClock.adjust("1 second");
      const after = yield* open(saved);
      yield* after.acquire;
      const offered: string[] = [];
      const stored: string[] = [];

      for (let count = 0; count < fresh; count += 1) {
        stored.push(yield* after.send);
        const read = yield* after.poll(position).pipe(Effect.result);

        if (Result.isSuccess(read)) {
          offered.push(...letterIds(read.success.events));
          position = read.success.throughSeq;
        }
      }

      expect(offered).toEqual(stored);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 25 } }
);
