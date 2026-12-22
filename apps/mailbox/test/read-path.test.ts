/* oxlint-disable typescript/promise-function-async -- Pass Effect runtime promises to the provider and fast-check. */
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as List from "@rat-king/lexicon/mailbox.list";
import { Arbitrary, Effect, Layer, Result, Schema } from "effect";
import * as fc from "fast-check";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { staticResolver } from "../src/auth.ts";
import { Caller, handlersLayer } from "../src/mailbox.ts";
import { sqliteStore } from "../src/sqlite.ts";
import type { Sql } from "../src/sqlite.ts";
import { MailboxStore } from "../src/store.ts";
import { pendingTraffic } from "../src/traffic-store.ts";
import { TestFailure } from "./celld.ts";
import { documents, testStore, unleasedSender } from "./helpers.ts";

const Action = Schema.Literals([
  "list",
  "append",
  "delegate",
  "flush",
  "reject",
  "noop",
]);

it.effect.prop(
  "reads never write; losing the write response leaves every committed outbox armed",
  [Arbitrary.schema(Schema.Array(Action).check(Schema.isMaxLength(16)))],
  ([random]) =>
    Effect.gen(function* proof() {
      const { envelope, keys } = yield* sealed();

      const docs = yield* documents(
        keys.sender.publicKey,
        keys.recipient.publicKey
      );

      const { sql } = yield* testStore;

      const admission = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
        message: { messageId: envelope.aad.messageId, senderDid },
        recipientDid,
        recordedAt: "2026-10-11T00:00:00.000Z",
        seq: 1,
        state: "accepted",
      });

      const message = {
        admission,
        canonicalBytes: "",
        current: admission,
        envelope,
      };

      const route = {
        copyId: "copy",
        delegateDid: senderDid,
        delegateName: "delegate",
        desk: "desk",
      };

      const queries: string[] = [];
      let reads = 0;
      let writes = 0;
      let commits = 0;
      let reject = false;

      const counted: Sql = {
        exec: (query, ...values) => {
          queries.push(query);

          return sql.exec(query, ...values);
        },
        transaction: (operation) => {
          reads += 1;

          return sql.transaction(operation);
        },
      };

      const layer = sqliteStore(
        counted,
        recipientDid,
        () => {
          commits += 1;
        },
        true,
        {
          transaction: (operation, shouldArm) => {
            try {
              writes += 1;

              const result = sql.transaction(() => {
                const value = operation();

                if (shouldArm()) {
                  if (reject) {
                    throw new TestFailure({ message: "failed alarm" });
                  }

                  sql.exec(
                    "INSERT OR IGNORE INTO metadata VALUES ('testAlarm','1')"
                  );
                }

                return value;
              });

              if (shouldArm()) {
                throw new TestFailure({ message: "crash after commit" });
              }

              return Promise.resolve(result);
            } catch (error) {
              return Promise.reject(
                new Error("Interrupted transaction", { cause: error })
              );
            }
          },
        }
      );

      const store = yield* MailboxStore.pipe(Effect.provide(layer));

      const recipient = yield* MailboxHandlers.pipe(
        Effect.provide(
          handlersLayer.pipe(
            Layer.provide(unleasedSender),
            Layer.provide(layer),
            Layer.provide(staticResolver(docs)),
            Layer.provide(Layer.succeed(Caller, { did: recipientDid }))
          )
        )
      );

      const params = yield* Schema.decodeUnknownEffect(List.Params)({
        limit: 1,
        recipientDid,
      });

      const model = { delegated: false, seq: 0, traffic: 0 };
      const real = { run: Effect.runPromise };

      const command = (
        action: typeof Action.Type
      ): fc.AsyncCommand<typeof model, typeof real> => ({
        check: () => true,
        run: () =>
          real.run(
            Effect.gen(function* step() {
              reject = action === "reject";

              if (action === "list") {
                let cursor: string | undefined;
                let seen = 0;

                do {
                  const before = { reads, writes };
                  queries.length = 0;

                  const page = yield* recipient.list(
                    cursor === undefined ? params : { ...params, cursor }
                  );

                  expect(reads).toBe(before.reads + 1);
                  expect(writes).toBe(before.writes);
                  expect(queries.every((q) => q.startsWith("SELECT"))).toBe(
                    true
                  );
                  ({ cursor } = page);
                  seen += page.events.length;
                } while (cursor !== undefined);

                expect(seen).toBe(model.seq);
              } else if (action === "flush") {
                sql.transaction(() => {
                  sql.exec("DELETE FROM traffic_outbox");
                  sql.exec(
                    "UPDATE messages SET value=json_remove(value,'$.delegationPending')"
                  );
                  sql.exec("DELETE FROM metadata WHERE key='testAlarm'");
                });
                model.traffic = 0;
                model.delegated = false;
              } else {
                const result = yield* store
                  .transaction((tx) => {
                    if (action === "noop") {
                      return;
                    }

                    if (action !== "delegate") {
                      const seq = tx.watermark() + 1;
                      tx.append({
                        $type: "sh.mschf.ratking.defs#receiptEvent",
                        receipt: { ...admission, seq },
                        seq,
                      });
                    }

                    tx.put(
                      action === "delegate" || model.delegated
                        ? { ...message, delegationPending: route }
                        : message
                    );
                  })
                  .pipe(Effect.result);

                expect(Result.isSuccess(result)).toBe(action === "noop");

                if (action === "append") {
                  model.seq += 1;
                  model.traffic += 1;
                }

                if (action === "delegate") {
                  model.delegated = true;
                }
              }

              expect(commits).toBe(0);
              expect(pendingTraffic(sql)).toHaveLength(model.traffic);
              expect(
                yield* store.readTransaction((tx) => tx.pendingDelegations())
              ).toHaveLength(Number(model.delegated));
              expect([
                ...sql.exec("SELECT 1 FROM metadata WHERE key='testAlarm'"),
              ]).toHaveLength(Number(model.delegated || model.traffic > 0));
            })
          ),
        toString: () => action,
      });

      const actions: readonly (typeof Action.Type)[] = [
        "reject",
        "delegate",
        "flush",
        "append",
        "append",
        "list",
        ...random,
      ];

      yield* Effect.tryPromise({
        catch: (cause) => new TestFailure({ message: String(cause) }),
        try: fc.asyncModelRun.bind(
          undefined,
          () => ({ model, real }),
          actions.map(command)
        ),
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 16 } }
);

it.effect.prop(
  "first open backfills the latest ack once and a rolled-back writer keeps it current",
  [Arbitrary.schema(Schema.Boolean)],
  ([hasHistory]) =>
    Effect.gen(function* migrate() {
      const { sql } = yield* testStore;

      const ack = (instant: string) =>
        sql.exec(
          "INSERT INTO messages VALUES ('sender','id',?) ON CONFLICT(sender,tid) DO UPDATE SET value=excluded.value",
          JSON.stringify({ current: { recordedAt: instant, state: "acked" } })
        );

      const first = "2026-10-11T00:00:00.000Z";
      const next = "2026-10-11T01:00:00.000Z";

      if (hasHistory) {
        ack(first);
      }

      sql.exec("DELETE FROM metadata WHERE key='lastAckAt'");
      let scans = 0;

      const open = () =>
        sqliteStore(
          {
            ...sql,
            exec: (query, ...bindings) => {
              if (query.includes("MAX(json_extract")) {
                scans += 1;
              }

              return sql.exec(query, ...bindings);
            },
          },
          recipientDid
        );

      const last = () => [
        ...sql.exec("SELECT value FROM metadata WHERE key='lastAckAt'"),
      ];

      open();
      expect(last()).toEqual([{ value: hasHistory ? first : "" }]);
      open();
      ack(next);
      open();
      expect(last()).toEqual([{ value: next }]);
      expect(scans).toBe(1);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 4 } }
);
