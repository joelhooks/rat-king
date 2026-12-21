import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import { Config, Effect, FileSystem, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { drive, mailboxPort } from "../../tools/cf-measure/driver.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { replicaInputs } from "./replica.ts";

const Summary = Schema.Struct({
  ackMs: Schema.Struct({ count: Schema.Int }),
  attempted: Schema.Int,
  errors: Schema.Record(Schema.String, Schema.Int),
  incomplete: Schema.Int,
});

const drill = Effect.gen(function* drill() {
  const { inputs, documents } = yield* replicaInputs;
  const local = () => serveLocal(inputs, JSON.stringify(documents), "drill");
  const primary = yield* local();

  const localReplica = Effect.gen(function* localReplica() {
    const fs = yield* FileSystem.FileSystem;
    const storage = yield* fs.makeTempDirectoryScoped();
    const docs = JSON.stringify(documents);
    yield* Effect.scoped(
      Effect.gen(function* bootstrap() {
        const endpoint = yield* serveLocal(inputs, docs, "replica", storage);

        for (const reader of inputs.readers) {
          const result = yield* Effect.promise(
            fetch.bind(globalThis, endpoint, {
              body: JSON.stringify({
                name: reader.did,
                objects: {},
                probe: "bootstrap",
              }),
              method: "POST",
            })
          );

          if (!result.ok) {
            return yield* refuse("Cold seed failed");
          }
        }

        return yield* Effect.void;
      })
    );
    yield* Effect.scoped(
      Effect.gen(function* standby() {
        const endpoint = yield* serveLocal(inputs, docs, "standby", storage);

        const result = yield* Effect.promise(
          fetch.bind(globalThis, endpoint, {})
        );

        if (result.status !== 503) {
          return yield* refuse("Standby is open");
        }

        return yield* Effect.void;
      })
    );

    return yield* serveLocal(inputs, docs, "rehearsal", storage);
  });

  const replica =
    process.argv[2] === "local"
      ? yield* localReplica
      : yield* Config.String("REPLICA_ORIGIN");

  if (
    process.argv[2] !== "local" &&
    (process.argv[2] !== "live" ||
      (yield* Config.String("REPLICA_DRILL_APPROVED")) !== "true" ||
      !/^https:\/\/rat-king-mailbox-replica\.[a-z0-9-]+\.workers\.dev$/u.test(
        replica
      ))
  ) {
    return yield* refuse("Unapproved rehearsal target");
  }

  for (const [label, endpoint] of [
    ["PRIMARY", primary],
    ["REPLICA", replica],
    ["RETURN", primary],
  ] as const) {
    let verified = false;

    const port = yield* mailboxPort(
      endpoint,
      inputs,
      documents,
      () => Effect.void
    );

    yield* drive(
      { burst: 1, drainSeconds: 7, perDay: 1, readers: 2, seconds: 10 },
      port,
      (event) =>
        Effect.sync(() => {
          if (event.kind === "summary" && Schema.is(Summary)(event)) {
            verified =
              event.attempted === 1 &&
              event.incomplete === 0 &&
              event.ackMs.count === 1 &&
              Object.keys(event.errors).length === 0;
          }
        })
    );

    if (!verified) {
      return yield* refuse("Missing exact encrypted receipt");
    }

    yield* Effect.log(`${label}_SEND_READ_ACK_PASS`);
  }

  return yield* Effect.void;
});

NodeRuntime.runMain(
  drill.pipe(
    Effect.scoped,
    Effect.provide([
      NodeHttpClient.layerUndici,
      NodeServices.layer,
      NodeCrypto.layer,
    ]),
    Effect.catchCause(() => Effect.fail(refuse("REPLICA_DRILL_FAILED")))
  )
);
