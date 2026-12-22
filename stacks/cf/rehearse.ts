import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import { refuse } from "@rat-king/alchemy-nest/plan-tools";
import type { Cell } from "@rat-king/mailbox/replica";
import { Config, Effect, FileSystem, Schema } from "effect";

import { drive, lookup, mailboxPort } from "../../tools/cf-measure/driver.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { localCut, post, settled } from "./local-cell.ts";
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

  const cut = (cell: typeof Cell.Type) =>
    localCut(source, cell, "0000000000000001:0000000000000002");

  const wake = Effect.fn("Rehearsal.wake")(function* wake(endpoint: string) {
    const [caller] = inputs.readers;

    if (
      caller === undefined ||
      (yield* lookup(endpoint, inputs, caller)) !== 200
    ) {
      return yield* refuse("Issuer did not answer");
    }

    return yield* Effect.log("ISSUER_LOOKUP_PASS");
  });

  const localReplica = Effect.fn("Rehearsal.localReplica")(
    function* localReplica(older: Effect.Success<ReturnType<typeof cut>>) {
      const storage = yield* fs.makeTempDirectoryScoped();
      yield* Effect.scoped(
        Effect.gen(function* seed() {
          const endpoint = yield* serveLocal(inputs, docs, "replica", storage);

          const cuts = [older];

          for (const { did } of inputs.readers) {
            cuts.push(yield* cut({ binding: "MAILBOX", name: did }));
          }

          for (const { objects } of cuts) {
            const status = yield* post(
              endpoint,
              inputs.service.did,
              objects,
              "rehearse"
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
    }
  );

  const mode = process.argv.at(2);

  const live =
    mode === "local" ? undefined : yield* Config.String("REPLICA_ORIGIN");

  if (
    live !== undefined &&
    ((mode !== "live" && mode !== "wake") ||
      (yield* Config.String("REPLICA_DRILL_APPROVED")) !== "true" ||
      !/^https:\/\/rat-king-mailbox-replica\.[a-z0-9-]+\.workers\.dev$/u.test(
        live
      ))
  ) {
    return yield* refuse("Unapproved rehearsal target");
  }

  if (live !== undefined && mode === "wake") {
    return yield* wake(live);
  }

  if (
    live !== undefined &&
    (yield* Config.String("REPLICA_REPAIR_FINISHED")) !== "true"
  ) {
    return yield* refuse("Standing repair is not confirmed");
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
    const issuer = yield* cut({ binding: "ISSUER", name: "issuer" });
    yield* leg("PRIMARY", primary);
    const { endpoint, storage } = yield* localReplica(issuer);
    yield* wake(endpoint);
    const { repaired } = yield* settled(storage);

    if (repaired === 0) {
      return yield* refuse("Standing repair had nothing to do");
    }

    yield* Effect.log("STANDING_REPAIR_PASS", { repaired });
    yield* leg("REPLICA", endpoint);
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
