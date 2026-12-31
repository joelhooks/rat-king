import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Effect, Schema } from "effect";
import { flow } from "effect/Function";

import type { Bindings } from "../../src/bindings.ts";
import { restore } from "../../src/replica-restore.ts";
import { trafficDid } from "../../src/traffic-store.ts";
import { Mailbox as LiveMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";
import { cutBody, seed } from "./replica-classes.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

export class Mailbox extends LiveMailbox {
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    const body = cutBody(ctx, "MAILBOX", "seed", seed);

    try {
      restore(ctx, "MAILBOX", body, seed);
    } catch (error) {
      if (error instanceof Error && error.message === "Wrong replica cell") {
        return;
      }

      throw error;
    }

    throw new TestFailure({
      message: "Replica restore accepted the Traffic journal",
    });
  }
}

export default {
  test: flow(
    Effect.fn("Fixture.trafficWindow")(function* trafficWindow(
      ...[, env]: readonly [controller: unknown, env: Bindings]
    ) {
      const cell = env.MAILBOX.getByName(trafficDid);

      const read = (
        params: Traffic.ParamsValue,
        issuer = "did:web:operator.example.invalid"
      ) =>
        Effect.promise((): ReturnType<typeof cell.readTraffic> =>
          cell.readTraffic(JSON.stringify(params), issuer)
        );

      for (const params of [
        {},
        { window: true },
        { cursor: "0", generation: "other" },
      ]) {
        const denied = yield* read(params, "did:web:stranger.example.invalid");

        if (
          denied.status !== 403 ||
          denied.body !== JSON.stringify({ error: "Forbidden" })
        ) {
          return yield* new TestFailure({
            message: "Traffic bounds or events exposed to a stranger",
          });
        }
      }

      for (const params of [
        {},
        { window: false },
        { window: true },
        { generation: "legacy" },
      ]) {
        const response = yield* read(params);

        const page = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Traffic.Output)
        )(response.body);

        if (response.status !== 200 || page.criticalCounts?.length !== 0) {
          return yield* new TestFailure({
            message: "Delegated reader lost critical counts",
          });
        }
      }

      for (const [cursor, status] of [
        ["01", 400],
        ["1", 410],
      ] as const) {
        const response = yield* read({ cursor, generation: "other" });

        if (
          response.status !== status ||
          (status === 400 &&
            response.body !== JSON.stringify({ error: "InvalidCursor" }))
        ) {
          return yield* new TestFailure({
            message: "Wrong checkpoint error precedence",
          });
        }
      }

      return true;
    }),
    Effect.runPromise
  ),
};
