import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { DidDocument } from "../../packages/lexicon/src/defs.ts";
import { mailboxPort } from "../../tools/cf-measure/driver.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { localCut, locate, post, using } from "./local-cell.ts";

const identity = (n: string) =>
  makeIdentity(`did:web:cfpreview-agent-${n}.test.invalid`);

const watermark = "0000000000000001:0000000000000002";

const request = "inspect/01234567-89ab-cdef-0123-456789abcdef";

it.live.prop(
  "a hosted agent's mailbox with unsettled mail copies without its age tables, and the standby neither keeps them nor arms their alarm",
  { nonce: Schema.Int },
  ({ nonce }) =>
    Effect.gen(function* aged() {
      const fs = yield* FileSystem.FileSystem;
      const source = yield* fs.makeTempDirectoryScoped();
      const replica = yield* fs.makeTempDirectoryScoped();
      const hosted = yield* identity("hosted");
      const service = yield* identity("service");
      const sender = yield* identity("sender");
      const inputs = { hosted, readers: [sender, hosted], service };

      const documents = yield* Schema.decodeUnknownEffect(
        Schema.Array(DidDocument)
      )([hosted, service, sender].map(document));

      const docs = JSON.stringify(documents);
      const cell = { binding: "MAILBOX", name: hosted.did } as const;

      const aging = Effect.fn("Test.aging")(function* aging(storage: string) {
        return using(yield* locate(storage, cell), (db) =>
          db
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'hosted_*' ORDER BY name"
            )
            .all()
            .map(({ name }) => name)
        );
      });

      const deliver = Effect.fn("Test.deliver")(function* deliver(
        view: "drill" | "rehearsal",
        storage: string
      ) {
        const endpoint = yield* serveLocal(inputs, docs, view, storage);

        const port = yield* mailboxPort(
          endpoint,
          inputs,
          documents,
          () => Effect.void
        );

        yield* port.send(0, 1, `${view}-${nonce}`);

        return yield* port.send(1, 0, `${view}-${nonce}`);
      }, Effect.scoped);

      const inspect = Effect.fn("Test.inspect")(function* inspect(
        endpoint: string
      ) {
        const answer = yield* Effect.promise(
          fetch.bind(globalThis, `${endpoint}/inspect`, {
            body: JSON.stringify({
              name: hosted.did,
              objects: { [request]: JSON.stringify(cell) },
              probe: "status",
            }),
            method: "POST",
          })
        );

        return yield* Effect.promise(answer.json.bind(answer));
      });

      yield* deliver("drill", source);
      expect(yield* aging(source)).toEqual(["hosted_age", "hosted_skips"]);
      const standby = serveLocal(inputs, docs, "replica", replica);

      yield* Effect.scoped(
        Effect.gen(function* seeded() {
          const endpoint = yield* standby;

          for (const { did } of inputs.readers) {
            const { objects } = yield* localCut(
              source,
              { binding: "MAILBOX", name: did },
              watermark
            );

            expect(yield* post(endpoint, service.did, objects, did)).toBe(200);
          }
        })
      );
      yield* Effect.scoped(
        Effect.gen(function* reopened() {
          expect(yield* inspect(yield* standby)).toMatchObject({
            alarm: null,
            diverged: false,
            watermark,
          });
        })
      );
      expect(yield* aging(replica)).toEqual([]);
      yield* deliver("rehearsal", replica);
      expect(yield* aging(replica)).toEqual(["hosted_age", "hosted_skips"]);
      yield* Effect.scoped(
        Effect.gen(function* returned() {
          expect(yield* inspect(yield* standby)).toMatchObject({
            diverged: true,
            watermark,
          });
        })
      );
      expect(yield* aging(replica)).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 2 }, timeout: 180_000 }
);
