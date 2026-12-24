import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Clock,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";

import {
  layer,
  ownIdentity,
  prepare,
  RatKingMailbox,
} from "../../packages/mailbox-client/src/index.ts";
import { drive, mailboxPort } from "./driver.ts";
import { freshInputs, generate, readInputs } from "./identities.ts";
import { serveLocal, supervise } from "./local.ts";
import type { Event } from "./model.ts";

it.live.prop(
  "a local worker still answers after logging a megabyte beyond its listen event",
  {
    lines: Schema.Int.check(Schema.isBetween({ maximum: 1100, minimum: 1024 })),
  },
  ({ lines }) =>
    Effect.gen(function* chattyWorker() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const inputs = yield* freshInputs(2);

      yield* fs.writeFileString(
        path.join(root, "config.capnp"),
        `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    compatibilityDate = "2025-01-01",
    modules = [(name = "worker.mjs", esModule = embed "worker.mjs")]
  ))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);`
      );
      yield* fs.writeFileString(
        path.join(root, "worker.mjs"),
        `
let count = 0;
export default {
  fetch(request) {
    if (request.method === "POST") {
      const line = "x".repeat(1024);
      for (; count < ${lines}; count++) console.log(line);
    }
    return new Response(String(count));
  }
};`
      );

      const origin = yield* supervise(root, inputs);

      const http = yield* HttpClient.HttpClient;

      for (const request of [http.post(origin), http.get(origin)]) {
        const body = yield* request.pipe(
          Effect.flatMap((response) => response.text),
          Effect.timeout("5 seconds")
        );

        expect(body).toBe(String(lines));
      }
    }).pipe(
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 2 }, timeout: 20_000 }
);

const textBindingLimit = 5100;

const sendingMs = 7000;

const settled = (events: readonly Event[], nowMs: number) => {
  const attempts = events.filter((event) => event.kind === "attempt");
  const started = attempts[0]?.time;

  return (
    Predicate.isNumber(started) &&
    nowMs - started > sendingMs &&
    attempts.length ===
      events.filter((event) => event.kind === "accepted").length &&
    attempts.length === events.filter((event) => event.kind === "acked").length
  );
};

it.live(
  "the hosted bundle serves leases, sends, deliveries and acks under workerd with documents over the text binding cap",
  () =>
    Effect.gen(function* hostedUnderWorkerd() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "cf-measure-local-",
      });

      const target = path.join(directory, "inputs");

      yield* generate(target, 8);

      const { inputs, documents } = yield* readInputs(
        target,
        path.join(target, "documents.json")
      );

      const text = yield* fs.readFileString(
        path.join(target, "documents.json")
      );

      expect(text.length).toBeGreaterThan(textBindingLimit);

      const origin = yield* serveLocal(inputs, text, "names");
      const [sender] = inputs.readers;

      if (sender === undefined) {
        throw new Error("Expected a sender identity");
      }

      const legacy = yield* prepare({
        endpoint: origin,
        own: yield* ownIdentity(sender),
        peers: [],
        serviceDid: inputs.service.did,
      });

      const missing = "did:web:missing.example.invalid";

      const envelope = yield* legacy.seal(missing, "fixture mail", {
        encrypt: false,
      });

      const rejected = yield* legacy.sendSealed(envelope);

      expect(rejected._tag).toBe("Rejected");
      expect(rejected).toMatchObject({
        error: { error: "NotRegistered", status: 404 },
      });

      const events: Event[] = [];

      const port = yield* mailboxPort(
        origin,
        inputs,
        documents,
        (event: Event) =>
          Effect.sync(() => {
            events.push(event);
          })
      );

      const driving = yield* drive(
        {
          burst: 2,
          drainSeconds: 60,
          perDay: 8_640_000,
          readers: 4,
          seconds: 60 + sendingMs / 1000,
        },
        port,
        (event) =>
          Effect.sync(() => {
            events.push(event);
          })
      ).pipe(Effect.provide(NodeCrypto.layer), Effect.forkScoped);

      yield* Clock.currentTimeNanos.pipe(
        Effect.map((nanos) => settled(events, Number(nanos) / 1_000_000)),
        Effect.repeat({
          schedule: Schedule.spaced("100 millis"),
          until: Boolean,
        }),
        Effect.raceFirst(Fiber.await(driving))
      );
      yield* Fiber.interrupt(driving);

      const spare = inputs.readers.at(4);

      if (spare === undefined) {
        throw new Error("Expected a spare reader identity");
      }

      const now = yield* Clock.currentTimeMillis;

      const released = yield* RatKingMailbox.pipe(
        Effect.flatMap((mailbox) =>
          mailbox.lease
            .acquire({
              did: spare.did,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: "spare",
              },
            })
            .pipe(
              Effect.flatMap((lease) =>
                mailbox.lease.release({
                  did: spare.did,
                  generation: lease.generation,
                  leaseId: lease.leaseId,
                })
              )
            )
        ),
        Effect.provide(
          layer({
            documents,
            endpoint: origin,
            identity: spare,
            serviceDid: inputs.service.did,
          })
        ),
        Effect.result
      );

      expect(released._tag).toBe("Success");

      const summary = events.at(-1);
      expect(summary).toMatchObject({ errors: {}, kind: "summary" });

      const totals = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          attempted: Schema.Number,
          incomplete: Schema.Number,
        })
      )(summary);

      expect(totals.attempted).toBeGreaterThanOrEqual(4);
      expect(totals.incomplete).toBe(0);
    }).pipe(
      Effect.provide([
        NodeHttpClient.layerUndici,
        NodeServices.layer,
        NodeCrypto.layer,
      ]),
      Effect.scoped
    ),
  120_000
);
