import { Effect, Result } from "effect";

import { bindScopedDeskSigner } from "../../src/desk-signer-client.ts";

const rejectName = process.argv[2] === "foreign";

const did = "did:web:alpha.example.test";

const scoped = Effect.gen(function* useInheritedSocket() {
  const identity = yield* bindScopedDeskSigner(
    3,
    rejectName ? "foreign" : "alpha",
    did
  );

  yield* identity.sign(new TextEncoder().encode("synthetic"));
}).pipe(Effect.scoped, Effect.result);

const outcome = await Effect.runPromise(scoped);

process.exitCode = Result.isFailure(outcome) === rejectName ? 0 : 1;

process.stdin.resume();
