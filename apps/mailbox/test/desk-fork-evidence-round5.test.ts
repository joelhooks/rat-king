import { it } from "@effect/vitest";
import * as Fork from "@rat-king/lexicon/desk.fork";
import * as Inbox from "@rat-king/lexicon/desk.inbox";
import { Effect, Layer, Schema } from "effect";
import { expect } from "vitest";

import { Caller } from "../src/caller.ts";
import { DeskStore, deskStore } from "../src/desk-store.ts";
import type { DeskSnapshotValue } from "../src/desk-store.ts";
import {
  DeskHandlers,
  DeskRegistry,
  deskHandlers,
  deskRoute,
} from "../src/desk.ts";
import { failure } from "../src/failure.ts";
import { testStore } from "./helpers.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 800, minimum: 1 }));

const desk = "did:web:fork-target.example.invalid";

const from = "did:web:fork-source.example.invalid";

const empty = (head: number): DeskSnapshotValue => ({
  delivered: [],
  deliveredThrough: head,
  head,
  items: [],
  replies: [],
});

const forkInput = Schema.decodeUnknownSync(Fork.Input);

const inboxParams = Schema.decodeUnknownSync(Inbox.Params);

const suite = (
  caller: string,
  choose: (store: typeof DeskStore.Service) => typeof DeskRegistry.Service
) =>
  Effect.gen(function* setup() {
    const { sql } = yield* testStore;
    const storage = deskStore(sql);
    const store = yield* DeskStore.pipe(Effect.provide(storage));
    const registry = choose(store);

    const handlers = yield* DeskHandlers.pipe(
      Effect.provide(
        deskHandlers(desk, []).pipe(
          Layer.provide(
            Layer.mergeAll(
              storage,
              Layer.succeed(Caller, { did: caller }),
              Layer.succeed(DeskRegistry, registry)
            )
          )
        )
      )
    );

    return { handlers, store };
  });

const noRegistry = () => ({
  parent: () => Effect.die("unexpected parent"),
  snapshot: () => Effect.die("unexpected snapshot"),
});

it.effect.prop(
  "forking refuses if the destination acquired a project during the source read",
  [n],
  ([atSeq]) =>
    Effect.gen(function* forkRace() {
      const { handlers, store } = yield* suite(from, (storage) => ({
        parent: () => Effect.succeed(from),
        snapshot: () =>
          storage.transaction((tx) => {
            tx.bindProject(`reserved-${atSeq}`);

            return empty(atSeq);
          }),
      }));

      const result = yield* handlers
        .fork(forkInput({ atSeq, desk, fromDid: from }))
        .pipe(Effect.flip);

      expect(result).toMatchObject({ error: "DeskNotEmpty", status: 409 });
      expect(
        yield* store.transaction((tx) => ({
          head: tx.head(),
          project: tx.project(),
        }))
      ).toEqual({ head: 0, project: `reserved-${atSeq}` });
    })
);

it.effect.prop(
  "an unavailable source snapshot leaves the destination vacant",
  [n],
  ([atSeq]) =>
    Effect.gen(function* sourceRefused() {
      const refusal = failure(
        "MailboxUnavailable",
        503,
        `source-${atSeq} unavailable`
      );

      const { handlers, store } = yield* suite(from, () => ({
        parent: () => Effect.succeed(from),
        snapshot: () => Effect.fail(refusal),
      }));

      expect(
        yield* handlers
          .fork(forkInput({ atSeq, desk, fromDid: from }))
          .pipe(Effect.flip)
      ).toBe(refusal);
      expect(yield* store.transaction((tx) => tx.empty())).toBe(true);
    })
);

it.effect.prop(
  "the fork fetches precisely the requested source revision and retains its selected cursor",
  [n],
  ([atSeq]) =>
    Effect.gen(function* snapshotAtRevision() {
      const { handlers, store } = yield* suite(from, () => ({
        parent: () => Effect.succeed(from),
        snapshot: (did, seq) =>
          Effect.sync(() => {
            expect(did).toBe(from);
            expect(seq).toBe(atSeq);

            return empty(seq);
          }),
      }));

      const reply = yield* handlers.fork(
        forkInput({ atSeq, desk, fromDid: from })
      );

      expect(reply).toEqual({
        atSeq,
        copied: 0,
        deliveredThrough: atSeq,
        desk,
        fromDid: from,
      });
      expect(yield* store.transaction((tx) => tx.head())).toBe(atSeq);
    })
);

it.effect.prop(
  "a desk query for a different destination fails as a routing error before it checks ownership",
  [n],
  ([i]) =>
    Effect.gen(function* wrongDesk() {
      const { handlers } = yield* suite(from, noRegistry);

      const fault = yield* handlers
        .inbox(inboxParams({ desk: `did:web:other${i}.example.invalid` }))
        .pipe(Effect.flip);

      expect(fault).toMatchObject({
        error: "InvalidRequest",
        message: "Wrong desk",
        status: 400,
      });
    })
);

it.effect.prop(
  "an unknown desk method does not fall through to a queue operation",
  [n],
  ([i]) =>
    Effect.gen(function* noDefaultMethod() {
      const { handlers } = yield* suite(desk, noRegistry);

      const reply = yield* deskRoute({
        input: undefined,
        method: "GET",
        nsid: `fixture.unknown${i}`,
        params: { desk },
      }).pipe(Effect.provideService(DeskHandlers, handlers));

      expect(reply).toEqual({
        body: '{"error":"InvalidRequest"}',
        status: 404,
      });
    })
);
