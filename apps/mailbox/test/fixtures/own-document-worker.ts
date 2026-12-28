/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import { Cause, Effect, Schema } from "effect";
import { flow } from "effect/Function";
import * as fc from "fast-check";

import { DidResolver } from "../../../../packages/mailbox-client/src/auth.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import type { Bindings } from "../../src/bindings.ts";
import { documentsLayer } from "../../src/documents.ts";
import { issuerInstance } from "../../src/issuer-object.ts";
import { Mailbox as ProductionMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

const PROJECTED = "names,retired,snapshot";

const Answers = Schema.Struct({ asked: Schema.String, direct: Schema.String });

export class Mailbox extends ProductionMailbox {
  view(views: string) {
    this.env = { ...this.env, NAME_STATE_VIEWS: views };
  }

  write(json: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO metadata (key,value) VALUES ('didDocument',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      json
    );
  }

  keyOf(did: string) {
    const answer = (layer: ReturnType<typeof documentsLayer>) =>
      DidResolver.use((resolver) =>
        resolver.resolve(did, `${did}#atproto`, "authentication")
      ).pipe(
        Effect.flatMap((key) =>
          Effect.promise(() => crypto.subtle.exportKey("jwk", key))
        ),
        Effect.map((jwk) => JSON.stringify(jwk)),
        Effect.catchTag("XrpcFailure", ({ error, message, status }) =>
          Effect.succeed(JSON.stringify([status, error, message]))
        ),
        Effect.provide(layer)
      );

    return Effect.runPromise(
      Effect.all({
        asked: answer(documentsLayer(this.env)),
        direct: answer(this.documents()),
      })
    );
  }
}

interface FixtureBindings extends Omit<Bindings, "MAILBOX"> {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const steps = [
  "damage",
  "register",
  "replace key",
  "retire",
  "store",
  "unretire",
] as const;

type Step = (typeof steps)[number];

let serial = 0;

const keyIn = (json: string) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        verificationMethod: Schema.NonEmptyArray(
          Schema.Struct({ publicKeyJwk: Schema.Struct({ x: Schema.String }) })
        ),
      })
    )
  )(json).verificationMethod[0].publicKeyJwk.x;

const compare = Effect.fn("Test.compare")(function* compare(
  bindings: FixtureBindings,
  views: string | undefined,
  run: readonly Step[]
) {
  serial += 1;

  const did = `did:web:owner-${serial}.example.invalid`;
  const issuer = bindings.ISSUER?.getByName(issuerInstance);
  const box = bindings.MAILBOX.getByName(did);
  const peer = `did:web:peer-${serial}.example.invalid`;
  const peerDocument = yield* document(yield* identity(peer));
  const peerKey = JSON.stringify(peerDocument);
  const first = JSON.stringify(yield* document(yield* identity(did)));
  const second = JSON.stringify(yield* document(yield* identity(did)));

  if (issuer === undefined) {
    return yield* new TestFailure({ message: "The issuer is missing" });
  }

  yield* Effect.promise(() =>
    Promise.resolve(bindings.MAILBOX.getByName(peer).storeDocument(peerKey))
  );
  yield* Effect.promise(() =>
    Promise.resolve(issuer.backfillDirectoryDocument(peerKey, true, peer))
  );

  if (views !== undefined) {
    yield* Effect.promise(() => Promise.resolve(box.view(views)));
  }

  let registered = false;
  let stored: string | undefined;

  const put = Effect.fn("Test.put")(function* put(json: string) {
    stored = json;
    yield* Effect.promise(() => Promise.resolve(box.write(json)));
  });

  const take: Record<Step, () => Effect.Effect<void>> = {
    damage: () => put("{"),
    register: Effect.fn("Test.register")(function* register() {
      registered = true;
      yield* Effect.promise(() =>
        Promise.resolve(issuer.backfillDirectoryDocument(first, true, did))
      );
    }),
    "replace key": () => put(second),
    retire: Effect.fn("Test.retire")(function* retire() {
      yield* Effect.promise(() =>
        Promise.resolve(
          box.retire(
            JSON.stringify({
              by: "did:web:operator.example.invalid",
              name: `owner-${serial}`,
              retiredAt: 1,
            }),
            true
          )
        )
      );
    }),
    store: Effect.fn("Test.store")(function* store() {
      if (stored === undefined) {
        stored = first;
        yield* Effect.promise(() => Promise.resolve(box.storeDocument(first)));
      }
    }),
    unretire: Effect.fn("Test.unretire")(function* unretire() {
      yield* Effect.promise(() => Promise.resolve(box.unretire()));
    }),
  };

  const expected = () => {
    if (views !== undefined && !registered) {
      return "[401";
    }

    if (stored === undefined) {
      return "[403";
    }

    return stored === "{" ? "[503" : keyIn(stored);
  };

  for (const step of ["look", ...run] as const) {
    if (step !== "look") {
      yield* take[step]();
    }

    const { asked, direct } = yield* Effect.promise(() =>
      Promise.resolve(box.keyOf(did))
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Answers)));

    if (asked !== direct || !direct.includes(expected())) {
      return yield* new TestFailure({
        message: `After ${step} the mailbox read ${direct}, a call to itself gave ${asked}, expected ${expected()}`,
      });
    }

    const other = yield* Effect.promise(() =>
      Promise.resolve(box.keyOf(peer))
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Answers)));

    if (
      other.asked !== other.direct ||
      !other.direct.includes(keyIn(peerKey))
    ) {
      return yield* new TestFailure({
        message: `After ${step} the mailbox read ${other.direct} for a peer whose own mailbox gives ${other.asked}`,
      });
    }
  }

  return yield* Effect.void;
});

const everyState = (bindings: FixtureBindings, views?: string) =>
  fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom(...steps), { maxLength: 8 }),
      (run) => Effect.runPromise(compare(bindings, views, run))
    ),
    {
      examples: [
        [["store", "retire", "unretire", "replace key", "damage"]],
        [["store", "register", "retire", "replace key", "damage"]],
      ],
      includeErrorInReport: true,
      numRuns: 40,
    }
  );

export default {
  test: flow(
    Effect.fn("Test.ownDocument")(function* ownDocument(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      yield* Effect.promise(() => everyState(bindings));
      yield* Effect.promise(() => everyState(bindings, PROJECTED));
    }),
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
    Effect.runPromise
  ),
};
