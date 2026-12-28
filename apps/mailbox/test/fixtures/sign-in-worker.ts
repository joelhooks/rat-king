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
  SILENT,
  silenced,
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

const LAST_MOMENT_MS = 50;

const RETRY_MS = 1000;

const NEVER_READ = "{";

export class Mailbox extends KnownMailbox {
  private readonly tokens = turningAway(
    this.env.AUTH_TOKENS,
    this.env.SERVICE_DID
  );
  private readonly boxes = silenced(this.env.MAILBOX);

  constructor(ctx: DurableObjectState, bindings: FixtureBindings) {
    super(ctx, bindings);

    if (ctx.id.name?.startsWith(SILENT) === true) {
      Effect.runFork(
        Effect.promise(() =>
          ctx.blockConcurrencyWhile(() =>
            Effect.runPromise(
              until(() => check.silent === "nobody").pipe(
                Effect.andThen(Effect.die("asleep"))
              )
            )
          )
        )
      );
    }
  }

  override know(documents: string) {
    super.know(documents);
    this.env = {
      ...this.env,
      AUTH_TOKENS: this.tokens,
      MAILBOX: this.boxes,
    };
  }

  wake() {
    return this.ctx.storage.getAlarm();
  }

  wakeAt(at: number | null) {
    return at === null
      ? this.ctx.storage.deleteAlarm()
      : this.ctx.storage.setAlarm(at);
  }

  waitingForTheJournal() {
    return [...this.ctx.storage.sql.exec("SELECT 1 FROM traffic_outbox")]
      .length;
  }

  lineEnds(how: "closes" | "breaks") {
    const [socket] = this.ctx.getWebSockets();

    if (socket === undefined) {
      return Promise.reject(new Error("No line is open"));
    }

    return how === "closes"
      ? this.webSocketClose(socket)
      : this.webSocketError(socket);
  }

  override webSocketClose(socket: WebSocket) {
    return check.closeUnheard
      ? Promise.resolve()
      : super.webSocketClose(socket);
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
  "only the mailbox knows the key": undefined,
  "someone else": 4401,
  "stored key unreadable": 4503,
  "time runs out": 4503,
  "token used before": 4401,
};

const causes: Partial<Record<Outcome, string>> = {
  "check answers late": "the check took longer than 5 seconds",
  "check breaks": "overloaded",
  "check never answers": "the check took longer than 5 seconds",
  "new table breaks": "overloaded",
  "old table breaks": "overloaded",
  "stored key unreadable": "stored document",
  "time runs out": "the check took longer than 5 seconds",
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

interface Boxes {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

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

  if (outcome === "time runs out") {
    clock.at += SIGN_IN_MS - LAST_MOMENT_MS;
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
    yield* forget(
      outcome !== "stored key unreadable" &&
        outcome !== "only the mailbox knows the key"
    );

    check.silent =
      outcome === "only the mailbox knows the key" ? "everyone" : "nobody";

    const lease = yield* real.acquire;
    const line = yield* real.open(lease);

    const before = yield* real.contents;

    logged.length = 0;

    const frames =
      outcome === "nothing said"
        ? yield* line.heard(
            Effect.sync(() => {
              clock.at += SIGN_IN_MS;
            }).pipe(Effect.andThen(real.alarm))
          )
        : yield* speak(ends, line, lease, outcome);

    check.silent = "nobody";

    if (outcome === "check never answers" || outcome === "time runs out") {
      check.givenUp = true;
      yield* Effect.sleep("20 millis");
    }

    yield* assert(
      expected[outcome] !== 4503 || Equal.equals(before, yield* real.contents),
      `${outcome}: a sign-in without an answer changed the mailbox`
    );

    const said = logged.filter((entry) =>
      entry.includes("Mailbox could not check a sign-in")
    );

    const cause = causes[outcome];

    yield* assert(
      line.closed() === expected[outcome] &&
        frames.length === (expected[outcome] === undefined ? 1 : 0),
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

const lineEndsAlone = Effect.fn("Test.lineEndsAlone")(function* lineEndsAlone(
  boxes: Boxes["MAILBOX"],
  recipient: string,
  { forget, real }: Ends,
  how: "closes" | "breaks",
  planned: "later" | "never" | "sooner"
) {
  const box = boxes.getByName(recipient);

  clock.at += LEASE_MS;
  check.outcome = "accepted";
  yield* forget(true);
  yield* real.hangUp;

  const lease = yield* real.acquire;
  const line = yield* real.open(lease);

  check.silent = "journal";
  yield* real.letter;
  check.silent = "everyone";

  const due = clock.at + RETRY_MS;
  const plans = { later: due + 1, never: null, sooner: due - 1 };
  const wake = Math.min(due, plans[planned] ?? due);

  yield* Effect.promise(() => box.wakeAt(plans[planned]));
  check.closeUnheard = how === "breaks";

  const over = yield* Effect.promise(() => box.lineEnds(how)).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () => Effect.succeed(false),
    })
  );

  const waiting = yield* Effect.promise(() => box.waitingForTheJournal());
  const later = yield* Effect.promise(() => box.wake());

  check.closeUnheard = false;
  check.silent = "nobody";
  yield* line.hangUp;
  yield* assert(
    over && waiting > 0 && later === wake,
    `A line that ${how} while no other mailbox answers, next wake ${planned}: over ${over}, ${waiting} notes waiting, wakes at ${later} instead of ${wake}`
  );
});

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
      ...[, bindings]: readonly [
        controller: unknown,
        env: Boxes & FixtureBindings,
      ]
    ) {
      Date.now = () => clock.at;
      Object.assign(console, { error: print, log: print, warn: print });

      const recipient = yield* identity("did:web:recipient.example.invalid");
      const sender = yield* identity("did:web:sender.example.invalid");
      const box = bindings.MAILBOX.getByName(recipient.did);
      const others = [yield* document(sender)];
      const own = yield* document(recipient);
      const everyone = [...others, own];

      const ends: Ends = {
        forget: (known) =>
          Effect.promise(() =>
            box.know(JSON.stringify(known ? everyone : others))
          ),
        real: yield* realFor(bindings, recipient, sender),
        stranger: yield* realFor(bindings, sender, recipient),
      };

      yield* ends.forget(false);
      yield* Effect.promise(() => box.storeDocument(JSON.stringify(own)));
      yield* Effect.promise(() => everyOutcome(ends));
      check.givenUp = true;

      for (const how of ["closes", "breaks"] as const) {
        for (const planned of ["later", "never", "sooner"] as const) {
          yield* lineEndsAlone(
            bindings.MAILBOX,
            recipient.did,
            ends,
            how,
            planned
          );
        }
      }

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
