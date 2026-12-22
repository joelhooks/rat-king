import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import { refuse } from "@rat-king/alchemy-nest/plan-tools";
import { Config, Effect, FileSystem, Schedule, Schema } from "effect";

import { drive, mailboxPort } from "../../tools/cf-measure/driver.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { localCut, post, repairs } from "./local-cell.ts";
import { replicaInputs } from "./replica.ts";

const Summary = Schema.Struct({
  ackMs: Schema.Struct({ count: Schema.Int }),
  attempted: Schema.Int,
  errors: Schema.Record(Schema.String, Schema.Int),
  incomplete: Schema.Int,
});

const drill = Effect.gen(function* drill() {
  const { inputs, documents } = yield* replicaInputs;
  const docs = JSON.stringify(documents);
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.makeTempDirectoryScoped();
  const primary = yield* serveLocal(inputs, docs, "drill", source);

  const localReplica = Effect.gen(function* localReplica() {
    const storage = yield* fs.makeTempDirectoryScoped();
    yield* Effect.scoped(
      Effect.gen(function* seed() {
        const endpoint = yield* serveLocal(inputs, docs, "replica", storage);

        for (const cell of [
          { binding: "ISSUER", name: "issuer" } as const,
          ...inputs.readers.map(
            ({ did }) => ({ binding: "MAILBOX", name: did }) as const
          ),
        ]) {
          const { objects } = yield* localCut(
            source,
            cell,
            "0000000000000001:0000000000000002"
          );

          const status = yield* post(
            endpoint,
            inputs.service.did,
            objects,
            cell.name
          );

          if (status !== 200) {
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

    const endpoint = yield* serveLocal(inputs, docs, "rehearsal", storage);

    return { endpoint, storage };
  });

  const live =
    process.argv[2] === "local"
      ? undefined
      : yield* Config.String("REPLICA_ORIGIN");

  if (
    live !== undefined &&
    (process.argv[2] !== "live" ||
      (yield* Config.String("REPLICA_DRILL_APPROVED")) !== "true" ||
      !/^https:\/\/rat-king-mailbox-replica\.[a-z0-9-]+\.workers\.dev$/u.test(
        live
      ))
  ) {
    return yield* refuse("Unapproved rehearsal target");
  }

  const leg = Effect.fn("Rehearsal.leg")(function* leg(
    label: string,
    endpoint: string
  ) {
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

    return yield* Effect.log(`${label}_SEND_READ_ACK_PASS`);
  });

  yield* leg("PRIMARY", primary);

  if (live === undefined) {
    const { endpoint, storage } = yield* localReplica;
    yield* leg("REPLICA", endpoint);

    const { planned } = yield* repairs(storage).pipe(
      Effect.filterOrFail(
        ({ remaining }) => remaining === 0,
        () => refuse("Standing repair is unfinished")
      ),
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 })
    );

    yield* Effect.log("STANDING_REPAIR_PASS", { planned });
  } else {
    yield* leg("REPLICA", live);
  }

  return yield* leg("RETURN", primary);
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
