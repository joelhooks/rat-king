import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, FileSystem, Path, Schema } from "effect";

import { pendingKey } from "../../apps/mailbox/src/replica.ts";
import { DidDocument } from "../../packages/lexicon/src/defs.ts";
import { mailboxPort } from "../../tools/cf-measure/driver.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { exportCell } from "./export.ts";

const recipient = (file: string, name: string) => {
  const db = new DatabaseSync(file, { readOnly: true });

  try {
    return (
      db.prepare("SELECT value FROM metadata WHERE key='recipient'").get()
        ?.value === name
    );
  } finally {
    db.close();
  }
};

const snapshot = (file: string, copy: string) => {
  const db = new DatabaseSync(file, { readOnly: true });

  try {
    db.prepare("VACUUM INTO ?").run(copy);

    return copy;
  } finally {
    db.close();
  }
};

const mark = (n: number) => `0000000000000001:000000000000000${n}`;

const identity = (n: string) =>
  makeIdentity(`did:web:cfpreview-transfer-${n}.test.invalid`);

it.live.prop(
  "rehearsal reads a primary ciphertext, then refuses incremental replication until reseeded",
  { nonce: Schema.Int },
  ({ nonce }) =>
    Effect.gen(function* transfer() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const storage = yield* fs.makeTempDirectoryScoped();
      const replica = yield* fs.makeTempDirectoryScoped();
      const hosted = yield* identity("hosted");
      const service = yield* identity("service");
      const sender = yield* identity("sender");
      const reader = yield* identity("reader");
      const inputs = { hosted, readers: [sender, reader], service };

      const documents = yield* Schema.decodeUnknownEffect(
        Schema.Array(DidDocument)
      )([hosted, service, sender, reader].map(document));

      const docs = JSON.stringify(documents);
      const payload = `transfer-${nonce}`;
      const primary = yield* serveLocal(inputs, docs, "drill", storage);

      const origin = yield* mailboxPort(
        primary,
        inputs,
        documents,
        () => Effect.void
      );

      yield* origin.send(0, 1, payload);
      const folder = path.join(storage, "Mailbox");
      const files = yield* fs.readDirectory(folder);

      const source = files.find(
        (file) =>
          file.endsWith(".sqlite") &&
          recipient(path.join(folder, file), reader.did)
      );

      if (source === undefined) {
        throw new Error("Missing primary mailbox");
      }

      const file = path.join(folder, source);
      const cell = { binding: "MAILBOX", name: reader.did } as const;

      const sendCut = Effect.fn("Test.sendCut")(function* sendCut(
        endpoint: string,
        version: number,
        previous: string | null
      ) {
        const watermark = mark(version);

        const image = snapshot(
          file,
          path.join(yield* fs.makeTempDirectoryScoped(), "image.sqlite")
        );

        const { body, head } = exportCell(
          cell,
          watermark,
          image,
          previous === null ? undefined : { file: image, watermark: previous }
        );

        expect(body).not.toContain(payload);
        const sampled = yield* Clock.currentTimeMillis;

        const objects = {
          [pendingKey({ ...cell, previous, watermark })]: JSON.stringify({
            body,
            digest: head.digest,
            sampled,
          }),
        };

        const result = yield* Effect.promise(
          fetch.bind(globalThis, endpoint, {
            body: JSON.stringify({
              name: reader.did,
              objects,
              probe: "switch",
            }),
            method: "POST",
          })
        );

        return result.status;
      });

      yield* Effect.scoped(
        Effect.gen(function* seed() {
          const endpoint = yield* serveLocal(inputs, docs, "replica", replica);
          expect(yield* sendCut(endpoint, 2, null)).toBe(200);
        })
      );
      yield* Effect.scoped(
        Effect.gen(function* opened() {
          const endpoint = yield* serveLocal(
            inputs,
            docs,
            "rehearsal",
            replica
          );

          const port = yield* mailboxPort(
            endpoint,
            inputs,
            documents,
            () => Effect.void
          );

          const observed = yield* Deferred.make<string>();
          yield* port
            .read(1, Effect.void, (body, ack) =>
              ack.pipe(
                Effect.andThen(Deferred.succeed(observed, body)),
                Effect.asVoid
              )
            )
            .pipe(Effect.forkScoped);
          expect(
            yield* Deferred.await(observed).pipe(Effect.timeout("10 seconds"))
          ).toBe(payload);
        })
      );
      const resumed = yield* serveLocal(inputs, docs, "replica", replica);

      const inspect = Effect.fn("Test.inspect")(function* inspect() {
        const objects = {
          "inspect/01234567-89ab-cdef-0123-456789abcdef": JSON.stringify({
            ...cell,
            challenge: true,
          }),
          "inspect/11234567-89ab-cdef-0123-456789abcdef": "{",
          "inspect/21234567-89ab-cdef-0123-456789abcdef": "x".repeat(1025),
          "inspect/bad": "bad",
        };

        const result = yield* Effect.promise(
          fetch.bind(globalThis, `${resumed}/inspect`, {
            body: JSON.stringify({
              name: reader.did,
              objects,
              probe: "status",
            }),
            method: "POST",
          })
        );

        expect(result.status).toBe(200);
        expect(result.headers.get("X-Remaining")).toBe("0");

        return yield* Effect.promise(result.json.bind(result));
      });

      expect(yield* inspect()).toMatchObject({
        ...cell,
        alarm: null,
        challenge: true,
        diverged: true,
        watermark: mark(2),
      });
      expect(yield* sendCut(resumed, 3, mark(2))).toBe(409);
      expect(yield* sendCut(resumed, 2, null)).toBe(409);
      expect(yield* sendCut(resumed, 4, null)).toBe(200);
      expect(yield* inspect()).toMatchObject({
        ...cell,
        alarm: null,
        diverged: false,
        watermark: mark(4),
      });
      expect(yield* sendCut(resumed, 5, mark(4))).toBe(200);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 3 }, timeout: 180_000 }
);
