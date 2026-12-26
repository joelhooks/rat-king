/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import type * as Lease from "@rat-king/lexicon/runtime.lease";
import { Effect, Equal } from "effect";
import { flow } from "effect/Function";
import * as fc from "fast-check";

import { identity } from "../../../../packages/mailbox-client/test/identity.ts";
import { PING_INTERVAL_MS, pingFrame, socketCodes } from "../../src/socket.ts";
import type { TestFailure } from "../celld.ts";
import { LEASE_MS, clock, assert, realFor } from "./subscribe-ping-mailbox.ts";
import type { FixtureBindings, Line, Real } from "./subscribe-ping-mailbox.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

export { Mailbox } from "./subscribe-ping-mailbox.ts";

interface Model {
  answeredAt: number;
  endsAt: number;
  lease: Lease.MainValue | undefined;
  line: Line | undefined;
  replaced: boolean;
}

const held = (model: Readonly<Model>) =>
  model.lease !== undefined && !model.replaced && model.endsAt > clock.at;

const expected = (type: "notice" | "pong", seq: number) => ({
  $type: `sh.mschf.ratking.mailbox.subscribe#${type}`,
  seq,
});

const command = (
  name: string,
  able: (model: Readonly<Model>) => boolean,
  act: (model: Model, real: Real) => Effect.Effect<void, TestFailure>
): fc.AsyncCommand<Model, Real> => ({
  check: able,
  run: (model, real) => Effect.runPromise(act(model, real)),
  toString: () => name,
});

const always = () => true;

const online = (model: Readonly<Model>) => model.line !== undefined;

const closes = Effect.fn("Test.closes")(function* closes(
  model: Model,
  line: Line,
  frames: readonly unknown[],
  code: number,
  what: string
) {
  yield* assert(
    frames.length === 0 && line.closed() === code,
    `${what}: expected a silent close with ${code}, got ${line.closed()} after ${JSON.stringify(frames)}`
  );
  model.line = undefined;
});

const leased = Effect.fn("Test.leased")(function* leased(
  model: Model,
  real: Real
) {
  if (model.lease !== undefined && held(model)) {
    return model.lease;
  }

  const { line } = model;
  const acquire = yield* Effect.cached(real.acquire);

  clock.at = Math.max(clock.at, model.endsAt);

  if (line !== undefined) {
    const frames = yield* line.heard(acquire.pipe(Effect.andThen(real.settle)));

    yield* closes(model, line, frames, socketCodes.stale, "A newer lease");
  }

  const lease = yield* acquire;

  model.lease = lease;
  model.endsAt = clock.at + LEASE_MS;
  model.replaced = false;

  return lease;
});

const signIn = command(
  "signIn",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const line = yield* real.open(yield* leased(model, real));
    const frames = yield* line.say(yield* real.signIn);

    yield* assert(
      Equal.equals(frames, [
        { ...expected("notice", yield* real.newest), answersPing: true },
      ]),
      `The first notice must say that a ping is answered: ${JSON.stringify(frames)}, closed ${line.closed()}`
    );
    model.line = line;
    model.answeredAt = 0;
  })
);

const pingFirst = command(
  "pingFirst",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const line = yield* real.open(yield* leased(model, real));

    yield* closes(
      { ...model },
      line,
      yield* line.say(pingFrame),
      socketCodes.auth,
      "Ping before signing in"
    );
  })
);

const moments = {
  "just before the lease ends": ({ endsAt }: Readonly<Model>) => endsAt - 1,
  "just before the next answer": ({ answeredAt }: Readonly<Model>) =>
    answeredAt + PING_INTERVAL_MS - 1,
  now: () => clock.at,
  "when the lease ends": ({ endsAt }: Readonly<Model>) => endsAt,
  "when the next answer is due": ({ answeredAt }: Readonly<Model>) =>
    answeredAt + PING_INTERVAL_MS,
};

const ping = (when: keyof typeof moments) =>
  command(
    `ping ${when}`,
    online,
    Effect.fnUntraced(function* act(model, real) {
      const { line } = model;

      if (line === undefined) {
        return;
      }

      clock.at = Math.max(clock.at, moments[when](model));

      const before = yield* real.contents;
      const frames = yield* line.say(pingFrame);

      const after = yield* real.contents;

      yield* assert(
        Equal.equals(after, before),
        `A ping changed the mailbox: ${before.filter((row) => !after.includes(row)).join(" ")} became ${after.filter((row) => !before.includes(row)).join(" ")}`
      );

      if (!held(model)) {
        yield* closes(model, line, frames, socketCodes.stale, "Lost lease");

        return;
      }

      const due = clock.at >= model.answeredAt + PING_INTERVAL_MS;

      yield* assert(
        line.closed() === undefined &&
          Equal.equals(
            frames,
            due ? [expected("pong", yield* real.newest)] : []
          ),
        `A ping ${due ? "" : "too soon "}heard ${JSON.stringify(frames)}, closed ${line.closed()}`
      );

      if (due) {
        model.answeredAt = clock.at;
      }
    })
  );

const letter = command(
  "letter",
  always,
  Effect.fnUntraced(function* act(model, real) {
    const { line } = model;
    const send = real.letter.pipe(Effect.andThen(real.settle));

    if (line === undefined) {
      yield* send;

      return;
    }

    const frames = yield* line.heard(send);

    if (held(model)) {
      yield* assert(
        Equal.equals(frames, [expected("notice", yield* real.newest)]),
        `A letter was announced as ${JSON.stringify(frames)}`
      );

      return;
    }

    yield* closes(
      model,
      line,
      frames,
      socketCodes.stale,
      "Letter after a lost lease"
    );
  })
);

const renew = command(
  "renew",
  held,
  Effect.fnUntraced(function* act(model, real) {
    if (model.lease !== undefined) {
      yield* real.renew(model.lease);
      model.endsAt = clock.at + LEASE_MS;
    }
  })
);

const replace = command(
  "replaceUnannounced",
  held,
  Effect.fnUntraced(function* act(model, real) {
    yield* real.replaceUnannounced;
    model.replaced = true;
  })
);

const wait = (ms: number) =>
  command(`wait(${ms})`, always, () =>
    Effect.sync(() => {
      clock.at += ms;
    })
  );

const other = (frame: string) =>
  command(
    `other(${JSON.stringify(frame)})`,
    online,
    Effect.fnUntraced(function* act(model) {
      if (model.line !== undefined) {
        yield* closes(
          model,
          model.line,
          yield* model.line.say(frame),
          socketCodes.auth,
          "A frame that is not the ping"
        );
      }
    })
  );

const commands = fc.commands(
  [
    fc.constant(signIn),
    fc.constant(signIn),
    fc.constant(ping("now")),
    fc.constant(ping("now")),
    fc.constant(ping("just before the next answer")),
    fc.constant(ping("when the next answer is due")),
    fc.constant(ping("just before the lease ends")),
    fc.constant(ping("when the lease ends")),
    fc.constant(pingFirst),
    fc.constant(letter),
    fc.constant(renew),
    fc.constant(replace),
    fc.constant(replace),
    fc.integer({ max: LEASE_MS, min: 1 }).map(wait),
    fc
      .oneof(
        fc.constantFrom(
          ` ${pingFrame}`,
          pingFrame.replace("}", ',"seq":1}'),
          pingFrame.replace("#ping", "#auth")
        ),
        fc.string().filter((text) => text !== pingFrame)
      )
      .map(other),
  ],
  { maxCommands: 30 }
);

const holds = (real: Real) =>
  fc.assert(
    fc.asyncProperty(commands, (steps) =>
      Effect.runPromise(
        Effect.promise(() =>
          fc.asyncModelRun(() => {
            clock.at += LEASE_MS;

            return {
              model: {
                answeredAt: 0,
                endsAt: 0,
                lease: undefined,
                line: undefined,
                replaced: false,
              },
              real,
            };
          }, steps)
        ).pipe(Effect.andThen(real.hangUp))
      )
    ),
    { includeErrorInReport: true, numRuns: 200 }
  );

export default {
  test: flow(
    Effect.fn("Test.subscribePing")(function* subscribePing(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      Date.now = () => clock.at;

      const real = yield* realFor(
        bindings,
        yield* identity("did:web:recipient.example.invalid"),
        yield* identity("did:web:sender.example.invalid")
      );

      yield* Effect.promise(() => holds(real));
    }),
    Effect.scoped,
    Effect.runPromise
  ),
};
