import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { Clock, DateTime, Effect, Equal, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { constant, flow } from "effect/Function";

import { serviceToken } from "../../../../packages/mailbox-client/src/auth.ts";
import {
  Identity,
  importSigning,
} from "../../../../packages/mailbox-client/src/identity.ts";
import type { Bindings } from "../../src/bindings.ts";
import worker from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer, Mailbox } from "../../src/worker.ts";

const requireEqual = (actual: Schema.Json, expected: Schema.Json) =>
  Equal.equals(actual, expected)
    ? Effect.void
    : Effect.fail(
        new TestFailure({
          message: `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        })
      );

const inOneMinute = Clock.currentTimeMillis.pipe(
  Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)))
);

export default {
  test: flow(
    Effect.fn("Fixture.standingInWorkerd")(function* standingInWorkerd(
      ...[, env]: readonly [
        controller: unknown,
        env: Bindings & { readonly READER: string },
      ]
    ) {
      const did = "did:web:team.desk.pi.ratking-fleet.invalid";

      const reader = yield* Schema.decodeEffect(
        Schema.fromJsonString(Identity)
      )(env.READER);

      const get = Effect.fn("Fixture.get")(function* get(
        nsid: string,
        query: Record<string, string>
      ) {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const token = yield* serviceToken(
          {
            aud: `${env.SERVICE_DID}#mailbox`,
            exp: now + 60,
            iat: now,
            iss: reader.did,
            jti: uuidV4Unsafe(),
            lxm: nsid,
          },
          yield* importSigning(reader),
          `${reader.did}#atproto`
        );

        const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");
        url.search = new URLSearchParams(query).toString();

        const response = yield* Effect.promise(
          constant(
            worker.fetch(
              new Request(url, {
                headers: { authorization: `Bearer ${token}` },
              }),
              env
            )
          )
        );

        yield* requireEqual(response.status, 200);

        return yield* Effect.promise(constant(response.json()));
      });

      const standing = get(GetStanding.Method.nsid, { did }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(GetStanding.Output))
      );

      const listed = get(ListNames.Method.nsid, { match: "team/desk" }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ListNames.Output)),
        Effect.map(({ names }) =>
          names.map((row) => [row.name, row.did, row.status ?? null])
        )
      );

      const settles = Effect.fn("Fixture.settles")(function* settles(
        status: string,
        after: string
      ) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const answer = yield* standing;

          if (
            answer.status === status &&
            answer.observedAt !== undefined &&
            answer.observedAt !== after
          ) {
            return answer.observedAt;
          }

          yield* Effect.sleep("20 millis");
        }

        return yield* new TestFailure({
          message: `The issuer never reported ${status}: ${JSON.stringify(yield* standing)}`,
        });
      });

      yield* requireEqual((yield* standing).status, "unknown");
      yield* requireEqual(yield* listed, []);

      const cell = env.MAILBOX.getByName(did);

      const lease = yield* Effect.promise(
        constant(
          cell.acquireLease(
            JSON.stringify({
              did,
              expiresAt: yield* inOneMinute,
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: "fixture",
              },
            })
          )
        )
      ).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Lease.Main))
        )
      );

      const fence = {
        did,
        generation: lease.generation,
        leaseId: lease.leaseId,
      };

      const acquired = yield* settles("live", "");

      yield* requireEqual(yield* listed, [["team/desk", did, "live"]]);

      yield* Effect.sleep("5 millis");
      yield* Effect.promise(
        constant(
          cell.renewLease(
            JSON.stringify({ ...fence, expiresAt: yield* inOneMinute })
          )
        )
      );

      const renewed = yield* settles("live", acquired);

      yield* Effect.sleep("5 millis");
      yield* Effect.promise(constant(cell.releaseLease(JSON.stringify(fence))));
      yield* settles("idle", renewed);
      yield* requireEqual(yield* listed, [["team/desk", did, "idle"]]);
    }, Effect.scoped),
    Effect.runPromise
  ),
};
