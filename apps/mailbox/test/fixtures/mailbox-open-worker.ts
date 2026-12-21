/* oxlint-disable typescript/promise-function-async -- Workerd fixture RPC adapters. */
import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Clock, Effect, Schema } from "effect";
import { flow } from "effect/Function";

import type { Bindings } from "../../src/bindings.ts";
import { Mailbox as LiveMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";
import { candidateDocument } from "./peer-lookup-mailbox.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

const did = (kind: string) => `did:web:${kind}.example.invalid`;

export class Mailbox extends LiveMailbox {
  constructor(ctx: DurableObjectState, bindings: Bindings) {
    const { sql } = ctx.storage;
    const { name } = ctx.id;

    if (name === did("traffic") || name === did("armed")) {
      sql.exec(
        "CREATE TABLE traffic_outbox (seq INTEGER PRIMARY KEY, value TEXT NOT NULL)"
      );
      sql.exec("INSERT INTO traffic_outbox VALUES (1,'{}')");
    }

    if (name === did("armed")) {
      void ctx.storage.setAlarm(
        Effect.runSync(Clock.currentTimeMillis) + 60_000
      );
    }

    if (name === did("delegation")) {
      sql.exec(
        "CREATE TABLE messages (sender TEXT NOT NULL, tid TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(sender, tid))"
      );
      sql.exec(
        "INSERT INTO messages VALUES ('sender','id',?)",
        JSON.stringify({ delegationPending: { copyId: "copy" } })
      );
    }

    if (name === did("standing")) {
      sql.exec(
        "CREATE TABLE name_outbox (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL)"
      );
      sql.exec("INSERT INTO name_outbox VALUES (1,1,'{}')");
    }

    super(ctx, { ...bindings, DELEGATION: "true", DID_DOCUMENTS: "[]" });
  }

  lookupAlarm() {
    return this.ctx.storage.getAlarm();
  }

  rejectedWrite() {
    return Effect.runPromise(
      Effect.tryPromise({
        catch: (cause) =>
          Schema.is(XrpcFailure)(cause)
            ? cause
            : new TestFailure({ message: String(cause) }),
        try: () => this.inject("sender", "missing", "invalid", 1),
      }).pipe(
        Effect.match({
          onFailure: (error) =>
            Schema.is(XrpcFailure)(error)
              ? `${error.status}:${error.error}`
              : String(error),
          onSuccess: () => "unexpected success",
        })
      )
    );
  }
}

export default {
  test: flow(
    Effect.fn("Fixture.mailboxOpen")(function* mailboxOpen(
      ...[, env]: readonly [
        unknown,
        { readonly MAILBOX: DurableObjectNamespace<Mailbox> },
      ]
    ) {
      const idle = env.MAILBOX.getByName(did("idle"));
      const doc = yield* candidateDocument(did("idle"));
      const before = yield* Effect.promise(() => idle.lookupAlarm());
      yield* Effect.promise(() => idle.storeDocument(JSON.stringify(doc)));

      const result = yield* Effect.promise(() =>
        idle.observedRegisteredDocument(did("idle"))
      );

      const after = yield* Effect.promise(() => idle.lookupAlarm());

      if (
        before !== null ||
        after !== null ||
        result.reach.wake !== "none" ||
        result.document === undefined
      ) {
        return yield* new TestFailure({
          message: "A successful issuer lookup must not manufacture a wake",
        });
      }

      const rejection = yield* Effect.promise(() => idle.rejectedWrite());

      if (rejection !== "409:LeaseMismatch") {
        return yield* new TestFailure({
          message: `Write lost its typed conflict: ${rejection}`,
        });
      }

      for (const kind of ["traffic", "standing", "delegation", "armed"]) {
        const cell = env.MAILBOX.getByName(did(kind));
        const now = yield* Clock.currentTimeMillis;
        const alarm = yield* Effect.promise(() => cell.lookupAlarm());

        if (
          alarm === null ||
          (kind === "armed" ? alarm < now + 50_000 : alarm > now + 5000)
        ) {
          return yield* new TestFailure({
            message: `${kind} alarm was ${alarm} on first request`,
          });
        }
      }

      return yield* Effect.void;
    }),
    Effect.runPromise
  ),
};
