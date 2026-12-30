import { it } from "@effect/vitest";
import { Deferred, Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import { sharedReason } from "../src/shared-id.ts";
import { Threads, threadsLayer } from "../src/threads.ts";

const ID = "3n5qx6hj2swlm";

it.prop(
  "when one id fits two senders, each unverified name has its note",
  [Schema.Boolean, Schema.UndefinedOr(Schema.Boolean)],
  ([first, second]) => {
    const senders = [
      { did: "did:web:one.example.invalid", from: "peer", verified: first },
      { did: "did:web:two.example.invalid", from: "gateway", verified: second },
    ];

    const named = senders.map(({ did, from, verified }) => {
      const mail = { did, from, id: ID };

      if (verified !== undefined) {
        Object.assign(mail, { verified });
      }

      return mail;
    });

    expect(sharedReason(ID, named)).toBe(
      `Id ${ID} doesn't clearly belong to one message. Use the id of the one you mean: ${senders
        .map(
          ({ did, from, verified }) =>
            `${ID}@${did} (from ${from}${verified === false ? ` (unverified name; sender ${did})` : ""})`
        )
        .join(", ")}`
    );
  }
);

it.effect.prop(
  "an answer that someone waits for keeps whether its sender is verified",
  [Schema.Boolean],
  ([verified]) =>
    Effect.gen(function* answer() {
      const threads = yield* Threads;
      const did = "did:web:one.example.invalid";
      const waiting = yield* threads.wait(ID, did);

      const settled = yield* threads.settle({
        body: "yes",
        cc: false,
        did,
        from: "gateway",
        id: "3n5qx6hj2swln",
        kind: "reply",
        label: Option.none(),
        replyTo: Option.some(ID),
        summary: Option.none(),
        verified,
      });

      expect(settled).toBe(true);
      expect(yield* Deferred.await(waiting)).toEqual({
        body: "yes",
        did,
        from: "gateway",
        id: "3n5qx6hj2swln",
        sealed: false,
        verified,
      });
    }).pipe(Effect.provide(threadsLayer))
);
