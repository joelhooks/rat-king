/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import type * as Lease from "@rat-king/lexicon/runtime.lease";
import { Cause, Effect, Exit, Equal, Schema, Stream } from "effect";
import { flow } from "effect/Function";
import * as fc from "fast-check";

import {
  watch,
  WebSocketPort,
} from "../../../../packages/mailbox-client/src/watch.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import {
  check,
  outcomes,
  SIGN_IN_MS,
  turningAway,
  until,
} from "./sign-in-check.ts";
import type { Outcome } from "./sign-in-check.ts";
import {
  assert,
  clock,
  LEASE_MS,
  lineTo,
  Mailbox as KnownMailbox,
  realFor,
} from "./subscribe-ping-mailbox.ts";
import type {
  FixtureBindings,
  Line,
  Real,
  TestIdentity,
} from "./subscribe-ping-mailbox.ts";

export { Issuer } from "../../src/worker.ts";

export { AuthTokens } from "./sign-in-check.ts";

const NEVER_READ = "{";

export class Mailbox extends KnownMailbox {
  private readonly tokens = turningAway(
    this.env.AUTH_TOKENS,
    this.env.SERVICE_DID
  );

  override know(documents: string) {
    super.know(documents);
    this.env = { ...this.env, AUTH_TOKENS: this.tokens };
  }

  override registeredDocument() {
    return check.outcome === "stored key unreadable"
      ? Effect.runPromise(Effect.succeed(NEVER_READ))
      : super.registeredDocument();
  }
}

const expected: Record<Outcome, number | undefined> = {
  accepted: undefined,
  "check answers late": 4503,
  "check breaks": 4503,
  "check never answers": 4503,
  garbage: 4401,
  "lease moves meanwhile": 4409,
  "new table breaks": 4503,
  "nothing said": 4408,
  "old table breaks": 4503,
  "someone else": 4401,
  "stored key unreadable": 4503,
  "token used before": 4401,
};

const causes: Partial<Record<Outcome, string>> = {
  "check answers late": "the check took longer than 5 seconds",
  "check breaks": "overloaded",
  "check never answers": "the check took longer than 5 seconds",
  "new table breaks": "overloaded",
  "old table breaks": "overloaded",
  "stored key unreadable": "stored document",
};

const logged: string[] = [];

const { error: complain } = console;

const print = (...parts: readonly unknown[]) => {
  logged.push(
    parts
      .map((part) =>
        Schema.is(Schema.String)(part) ? part : JSON.stringify(part)
      )
      .join(" ")
  );
};

interface Ends {
  readonly forget: (known: boolean) => Effect.Effect<unknown>;
  readonly real: Real;
  readonly stranger: Real;
}

const speak = Effect.fn("Test.speak")(function* speak(
  { real, stranger }: Ends,
  line: Line,
  lease: Lease.MainValue,
  outcome: Outcome
) {
  if (outcome === "garbage") {
    return yield* line.say("!");
  }

  const mine = yield* (outcome === "someone else" ? stranger : real).signIn;

  if (outcome === "token used before") {
    const other = yield* real.open(lease);

    yield* other.say(mine);
    yield* other.hangUp;
  }

  if (outcome === "check never answers") {
    yield* Effect.forkChild(
      until(() => check.asked).pipe(
        Effect.andThen(
          Effect.sync(() => {
            clock.at += SIGN_IN_MS;
          })
        ),
        Effect.andThen(real.alarm)
      )
    );
  }

  return yield* line.say(mine);
});

const attempt = (ends: Ends, outcome: Outcome) =>
  Effect.gen(function* signIn() {
    const { forget, real } = ends;

    clock.at += LEASE_MS;
    check.asked = false;
    check.givenUp = false;
    check.outcome = outcome;
    yield* forget(outcome !== "stored key unreadable");

    const lease = yield* real.acquire;
    const line = yield* real.open(lease);

    logged.length = 0;

    const frames =
      outcome === "nothing said"
        ? yield* line.heard(
            Effect.sync(() => {
              clock.at += SIGN_IN_MS;
            }).pipe(Effect.andThen(real.alarm))
          )
        : yield* speak(ends, line, lease, outcome);

    if (outcome === "check never answers") {
      check.givenUp = true;
      yield* Effect.sleep("20 millis");
    }

    const said = logged.filter((entry) =>
      entry.includes("Mailbox could not check a sign-in")
    );

    const cause = causes[outcome];

    yield* assert(
      line.closed() === expected[outcome] &&
        frames.length === (outcome === "accepted" ? 1 : 0),
      `${outcome}: closed ${line.closed()} instead of ${expected[outcome]}, heard ${JSON.stringify(frames)}`
    );
    yield* assert(
      cause === undefined
        ? said.length === 0
        : said.length === 1 && said[0]?.includes(cause) === true,
      `${outcome}: the log should ${cause === undefined ? "stay silent" : `name "${cause}" once`}: ${JSON.stringify(said)}`
    );
    yield* line.hangUp;
  });

const everyOutcome = (ends: Ends) =>
  fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom(...outcomes), { maxLength: 8, minLength: 1 }),
      (steps) =>
        Effect.runPromise(
          Effect.forEach(steps, (outcome) => attempt(ends, outcome), {
            discard: true,
          })
        )
    ),
    {
      examples: outcomes.map((outcome) => [[outcome]]),
      includeErrorInReport: true,
      numRuns: 60,
    }
  );

const readerReturns = Effect.fn("Test.readerReturns")(function* readerReturns(
  bindings: FixtureBindings,
  recipient: TestIdentity,
  { forget, real }: Ends,
  broken: number
) {
  clock.at += LEASE_MS;

  const fails = (failing: boolean) => {
    check.outcome = failing ? "check breaks" : "accepted";

    return forget(true);
  };

  yield* fails(broken > 0);

  const lease = yield* real.acquire;
  const newest = yield* real.newest;
  const lost: string[] = [];

  const first = yield* watch(
    {
      documents: [],
      endpoint: "https://mail.example.invalid",
      identity: recipient,
      serviceDid: bindings.SERVICE_DID,
    },
    () => Effect.succeed({ events: [], throughSeq: newest + 1 }),
    newest,
    lease,
    ({ error }) => {
      lost.push(error ?? "unknown");

      return fails(lost.length < broken).pipe(Effect.asVoid);
    }
  ).pipe(
    Stream.runHead,
    Effect.provideService(WebSocketPort, lineTo(bindings)),
    Effect.timeout("20 seconds"),
    Effect.exit
  );

  yield* assert(
    Exit.isSuccess(first) &&
      Equal.equals(
        lost,
        Array.from({ length: broken }, () => "SocketDisconnected")
      ),
    `After ${broken} failed checks the reader ended with ${JSON.stringify(first)} and lost ${JSON.stringify(lost)}`
  );
});

export default {
  test: flow(
    Effect.fn("Test.signIn")(function* signIn(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      Date.now = () => clock.at;
      Object.assign(console, { error: print, log: print, warn: print });

      const recipient = yield* identity("did:web:recipient.example.invalid");
      const sender = yield* identity("did:web:sender.example.invalid");
      const box = bindings.MAILBOX.getByName(recipient.did);
      const others = [yield* document(sender)];
      const everyone = [...others, yield* document(recipient)];

      const ends: Ends = {
        forget: (known) =>
          Effect.promise(() =>
            box.know(JSON.stringify(known ? everyone : others))
          ),
        real: yield* realFor(bindings, recipient, sender),
        stranger: yield* realFor(bindings, sender, recipient),
      };

      yield* Effect.promise(() => everyOutcome(ends));
      yield* ends.forget(true);

      for (const broken of [0, 1, 3]) {
        yield* readerReturns(bindings, recipient, ends, broken);
      }
    }),
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        complain(Cause.pretty(cause));
      })
    ),
    Effect.scoped,
    Effect.runPromise
  ),
};
