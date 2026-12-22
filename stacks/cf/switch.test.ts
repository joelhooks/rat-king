import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, FileSystem, Path, Schedule, Schema } from "effect";

import { DidDocument } from "../../packages/lexicon/src/defs.ts";
import * as ListNames from "../../packages/lexicon/src/identity.listNames.ts";
import { Transport } from "../../packages/lexicon/src/transport.ts";
import { transportLayer } from "../../packages/mailbox-client/src/index.ts";
import { mailboxPort } from "../../tools/cf-measure/driver.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { localCut, post, repairs } from "./local-cell.ts";

const mark = (n: number) => `0000000000000001:000000000000000${n}`;

const identity = (n: string) =>
  makeIdentity(`did:web:cfpreview-transfer-${n}.test.invalid`);

it.live.prop(
  "rehearsal answers no name lookup from an unseeded issuer, reads a primary ciphertext, then refuses incremental replication until reseeded",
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
      yield* origin
        .read(0, Effect.void, (_, ack) => ack)
        .pipe(Effect.forkScoped);
      const cell = { binding: "MAILBOX", name: reader.did } as const;

      const lookup = (endpoint: string) =>
        Transport.pipe(
          Effect.flatMap((transport) =>
            transport.request({
              input: undefined,
              method: "GET",
              nsid: ListNames.Method.nsid,
              params: {},
            })
          ),
          Effect.provide(
            transportLayer(endpoint, `${service.did}#mailbox`, reader)
          )
        );

      const sendCut = Effect.fn("Test.sendCut")(function* sendCut(
        endpoint: string,
        version: number,
        previous: string | null
      ) {
        const { body, objects } = yield* localCut(
          storage,
          cell,
          mark(version),
          previous
        );

        expect(body).not.toContain(payload);

        return yield* post(endpoint, reader.did, objects, "switch");
      });

      yield* Effect.scoped(
        Effect.gen(function* seed() {
          const endpoint = yield* serveLocal(inputs, docs, "replica", replica);

          for (const seeded of [
            { binding: "ISSUER", name: "issuer" },
            { binding: "MAILBOX", name: sender.did },
          ] as const) {
            const { objects } = yield* localCut(storage, seeded, mark(2)).pipe(
              Effect.retry({
                schedule: Schedule.spaced("100 millis"),
                times: 100,
              })
            );

            expect(
              yield* post(endpoint, reader.did, objects, seeded.name)
            ).toBe(200);
          }

          expect(yield* sendCut(endpoint, 2, null)).toBe(200);
        })
      );

      const partial = path.join(yield* fs.makeTempDirectoryScoped(), "cells");
      yield* fs.copy(replica, partial);
      yield* fs.remove(path.join(partial, "Issuer"), { recursive: true });

      const refused = yield* Effect.scoped(
        serveLocal(inputs, docs, "rehearsal", partial).pipe(
          Effect.flatMap(lookup)
        )
      );

      expect(refused).toMatchObject({ status: 503 });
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

          expect(yield* lookup(endpoint)).toMatchObject({ status: 200 });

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

          const { planned } = yield* repairs(replica).pipe(
            Effect.filterOrFail(
              ({ remaining }) => remaining === 0,
              () => "Standing repair is unfinished"
            ),
            Effect.retry({
              schedule: Schedule.spaced("100 millis"),
              times: 100,
            })
          );

          expect(planned).toBeGreaterThan(0);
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
