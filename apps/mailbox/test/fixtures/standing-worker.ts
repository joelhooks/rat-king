/* oxlint-disable typescript/promise-function-async -- The fake issuer rejects at the same RPC boundary the real one answers. */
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
import worker, { Issuer as LiveIssuer } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Mailbox } from "../../src/worker.ts";

let dropping = false;

export class Issuer extends LiveIssuer {
  override observeStanding(json: string) {
    return dropping
      ? Promise.reject(new TestFailure({ message: "standing push dropped" }))
      : super.observeStanding(json);
  }
}

const requireEqual = (actual: Schema.Json, expected: Schema.Json) =>
  Equal.equals(actual, expected)
    ? Effect.void
    : Effect.fail(
        new TestFailure({
          message: `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        })
      );

const expiryIn = (ms: number) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now + ms)))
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
        for (let attempt = 0; attempt < 300; attempt += 1) {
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
              expiresAt: yield* expiryIn(60_000),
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

      const renew = Effect.fn("Fixture.renew")(function* renew(ms: number) {
        const expiresAt = yield* expiryIn(ms);

        yield* Effect.sleep("5 millis");
        yield* Effect.promise(
          constant(cell.renewLease(JSON.stringify({ ...fence, expiresAt })))
        );

        return Date.parse(expiresAt);
      });

      const heldBack = Effect.fn("Fixture.heldBack")(function* heldBack(
        status: string,
        observedAt: string
      ) {
        const answer = yield* standing;

        yield* requireEqual(
          [answer.status, answer.observedAt ?? null],
          [status, observedAt]
        );
      });

      yield* renew(60_000);
      const renewed = yield* settles("live", acquired);

      dropping = true;
      yield* renew(60_000);
      yield* Effect.sleep("1500 millis");
      yield* heldBack("live", renewed);
      dropping = false;
      const caughtUp = yield* settles("live", renewed);

      const expiresAt = yield* renew(2000);
      const short = yield* settles("live", caughtUp);

      dropping = true;
      yield* Effect.promise(constant(cell.releaseLease(JSON.stringify(fence))));
      yield* heldBack("live", short);
      yield* Effect.sleep(expiresAt - (yield* Clock.currentTimeMillis));
      yield* heldBack("idle", short);
      dropping = false;
      yield* settles("idle", short);
      yield* requireEqual(yield* listed, [["team/desk", did, "idle"]]);
    }, Effect.scoped),
    Effect.runPromise
  ),
};
