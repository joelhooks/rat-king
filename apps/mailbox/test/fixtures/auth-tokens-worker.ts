/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks and fast-check commands. */
import { Effect } from "effect";
import { flow } from "effect/Function";
import * as fc from "fast-check";

import { AuthTokens as ProductionAuthTokens } from "../../src/auth-tokens.ts";
import type { TokenRecord } from "../../src/auth-tokens.ts";
import type { Bindings } from "../../src/bindings.ts";
import { loginTables } from "../../src/mailbox-declaration.ts";
import { ReplayAuthority, replayLayer } from "../../src/replay.ts";
import { byExpiryName } from "../../src/replica.ts";
import { TestFailure } from "../celld.ts";

export { Issuer, Mailbox } from "../../src/worker.ts";

const SWITCH_SECONDS = 120;

const clock = { at: 1_800_000_000_000 };

const second = (millis: number) => Math.floor(millis / 1000);

export class AuthTokens extends ProductionAuthTokens {
  consumeAsReleasedBefore(
    issuer: string,
    jti: string,
    exp: number,
    now: number
  ) {
    const { sql } = this.ctx.storage;

    return this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM tokens WHERE exp <= ?", second(now));

      const known = sql
        .exec("SELECT jti FROM tokens WHERE issuer=? AND jti=?", issuer, jti)
        .toArray();

      if (known.length) {
        return false;
      }

      sql.exec(
        "INSERT INTO tokens (issuer,jti,exp) VALUES (?,?,?)",
        issuer,
        jti,
        exp
      );

      return true;
    });
  }

  tablesHolding(jti: string) {
    const { sql } = this.ctx.storage;

    return sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tokens%'"
      )
      .toArray()
      .map(({ name }) => name)
      .filter(
        (name) =>
          sql.exec(`SELECT jti FROM "${name}" WHERE jti=?`, jti).toArray()
            .length > 0
      );
  }

  leftovers() {
    const { sql } = this.ctx.storage;
    const now = second(clock.at);

    return (
      sql.exec("SELECT jti FROM tokens WHERE exp <= ?", now).toArray().length +
      sql
        .exec(
          "SELECT jti FROM tokens_by_expiry WHERE place < ?",
          (now + 1) * 2 ** 20
        )
        .toArray().length
    );
  }
}

interface FixtureBindings extends Omit<Bindings, "AUTH_TOKENS"> {
  readonly AUTH_TOKENS: DurableObjectNamespace<AuthTokens>;
}

interface Token {
  readonly exp: number;
  readonly iss: string;
  readonly jti: string;
}

const releases = ["before", "both", "after"] as const;

type Release = (typeof releases)[number];

interface Use {
  readonly release: Release;
  readonly token: Token;
  readonly now: number;
}

interface Real {
  readonly leftovers: Effect.Effect<number>;
  readonly tablesHolding: (token: Token) => Effect.Effect<readonly string[]>;
  readonly use: (use: Use) => Effect.Effect<TokenRecord>;
}

interface Model {
  readonly live: Set<Release>;
  readonly spent: Set<Token>;
  readonly stoppedAt: Map<Release, number>;
  readonly tokens: Token[];
}

const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

const refusals = new Map<string, TokenRecord>([
  ["Reused service token", "reused"],
  ["Service token expired by the token store's clock", "expired"],
]);

const realFor = (env: FixtureBindings, service: string): Real => {
  const byName = env.AUTH_TOKENS.getByName(service);
  const byExpiry = env.AUTH_TOKENS.getByName(byExpiryName(service));

  const both = Effect.fnUntraced(
    function* both(token: Token, now: number) {
      const replay = yield* ReplayAuthority;

      return yield* replay
        .consume(
          {
            ...token,
            aud: `${service}#mailbox`,
            iat: second(now),
            lxm: "test",
          },
          now
        )
        .pipe(
          Effect.as<TokenRecord>("recorded"),
          Effect.catch((error) => {
            const reason = refusals.get(error.message);

            return error.status === 401 && reason !== undefined
              ? Effect.succeed(reason)
              : Effect.fail(error);
          })
        );
    },
    Effect.provide(replayLayer({ ...env, SERVICE_DID: service })),
    Effect.orDie
  );

  return {
    leftovers: Effect.all([
      Effect.promise(() => byName.leftovers()),
      Effect.promise(() => byExpiry.leftovers()),
    ]).pipe(Effect.map(([old, fresh]) => old + fresh)),
    tablesHolding: ({ jti }) =>
      Effect.all([
        Effect.promise(() => byName.tablesHolding(jti)),
        Effect.promise(() => byExpiry.tablesHolding(jti)),
      ]).pipe(Effect.map((held) => held.flat())),
    use: ({ now, release, token }) => {
      const { exp, iss, jti } = token;

      if (exp <= second(now)) {
        return Effect.succeed("expired");
      }

      if (release === "both") {
        return both(token, now);
      }

      return release === "before"
        ? Effect.promise(() =>
            byName.consumeAsReleasedBefore(iss, jti, exp, now)
          ).pipe(Effect.map((accepted) => (accepted ? "recorded" : "reused")))
        : Effect.promise(() => byExpiry.consumeByExpiry(iss, jti, exp, now));
    },
  };
};

const command = (
  name: string,
  able: (model: Readonly<Model>) => boolean,
  act: (model: Model, real: Real) => Effect.Effect<void, TestFailure>
): fc.AsyncCommand<Model, Real> => ({
  check: able,
  run: (model, real) => Effect.runPromise(act(model, real)),
  toString: () => name,
});

const signs = ({ life }: { readonly life: number }) =>
  command(
    `sign(${life} s)`,
    () => true,
    ({ tokens }) =>
      Effect.sync(() => {
        const place = tokens.length;

        tokens.push({
          exp: second(clock.at) + life,
          iss: `did:web:caller-${place % 2}.example.invalid`,
          jti: `token-${Math.floor(place / 2)}`.padEnd(16, "."),
        });
      })
  );

const waits = ({ seconds }: { readonly seconds: number }) =>
  command(
    `wait(${seconds} s)`,
    () => true,
    () =>
      Effect.sync(() => {
        clock.at += seconds * 1000;
      })
  );

const answerDue = (expired: boolean, spent: boolean): TokenRecord => {
  if (expired) {
    return "expired";
  }

  return spent ? "reused" : "recorded";
};

const uses = (step: {
  readonly pick: number;
  readonly release: Release;
  readonly skews: readonly number[];
}) =>
  command(
    `use(${JSON.stringify(step)})`,
    ({ live, tokens }) => live.has(step.release) && tokens.length > 0,
    Effect.fnUntraced(function* act(model, real) {
      const { release } = step;
      const token = model.tokens.at(-1 - (step.pick % model.tokens.length));

      if (token === undefined) {
        return;
      }

      const times = step.skews.map(
        (skew) => clock.at + (release === "before" ? 0 : skew * 1000)
      );

      const answers = yield* Effect.all(
        times.map((now) => real.use({ now, release, token })),
        { concurrency: "unbounded" }
      );

      const accepted = answers.filter((answer) => answer === "recorded").length;
      const expired = token.exp <= second(clock.at);
      const spent = model.spent.has(token);
      const fresh = !spent && !expired;

      yield* assert(
        accepted <= (fresh ? 1 : 0),
        `${accepted} of ${times.length} uses accepted of a token that was ${fresh ? "good for one" : "spent or expired"}`
      );

      const [only] = times;

      if (
        times.length === 1 &&
        only !== undefined &&
        token.exp > second(only) &&
        (fresh || release !== "before")
      ) {
        const due = answerDue(expired, spent);

        yield* assert(
          answers[0] === due,
          `The answer was ${String(answers[0])} for a token that was ${due}`
        );

        if (fresh && release === "both") {
          const left = yield* real.leftovers;
          const held = yield* real.tablesHolding(token);

          yield* assert(left === 0, `${left} expired records were kept`);

          yield* assert(
            held.toSorted().join(", ") === loginTables.toSorted().join(", "),
            `The token is in ${held.join(", ")}, the build states ${loginTables.join(", ")}`
          );
        }
      }

      if (token.exp > second(Math.min(...times))) {
        model.spent.add(token);
      }
    })
  );

const opposite = { after: "before", before: "after", both: undefined } as const;

const starts = (release: Release) =>
  command(
    `start(${release})`,
    ({ live, stoppedAt }) => {
      const other = opposite[release];

      return (
        !live.has(release) &&
        (other === undefined ||
          (!live.has(other) &&
            clock.at - (stoppedAt.get(other) ?? 0) >= SWITCH_SECONDS * 1000))
      );
    },
    ({ live }) => Effect.sync(() => live.add(release))
  );

const stops = (release: Release) =>
  command(
    `stop(${release})`,
    ({ live }) => live.has(release) && live.size > 1,
    ({ live, stoppedAt }) =>
      Effect.sync(() => {
        live.delete(release);
        stoppedAt.set(release, clock.at);
      })
  );

const release = fc.constantFrom(...releases);

const lifetime = fc.constantFrom(1, 3, 6, 60, 65);

const use = fc
  .record({
    pick: fc.nat({ max: 3 }),
    release,
    skews: fc.array(fc.integer({ max: 5, min: -5 }), {
      maxLength: 2,
      minLength: 1,
    }),
  })
  .map(uses);

const commands = fc.commands(
  [
    fc.record({ life: lifetime }).map(signs),
    fc
      .record({
        seconds: fc.oneof(
          fc.integer({ max: 8, min: 0 }),
          fc.constantFrom(30, SWITCH_SECONDS)
        ),
      })
      .map(waits),
    use,
    use,
    use,
    release.map(starts),
    release.map(stops),
  ],
  { maxCommands: 60, size: "max" }
);

const holds = (env: FixtureBindings) => {
  let run = 0;

  return fc.assert(
    fc.asyncProperty(release, commands, (first, steps) =>
      fc.asyncModelRun(() => {
        run += 1;
        clock.at += SWITCH_SECONDS * 1000;

        return {
          model: {
            live: new Set<Release>([first]),
            spent: new Set<Token>(),
            stoppedAt: new Map<Release, number>(),
            tokens: [],
          },
          real: realFor(env, `did:web:mail-${run}.example.invalid`),
        };
      }, steps)
    ),
    { includeErrorInReport: true, numRuns: 400 }
  );
};

export default {
  test: flow(
    Effect.fn("Test.authTokens")(function* authTokens(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      Date.now = () => clock.at;

      yield* Effect.promise(() => holds(bindings));
    }),
    Effect.runPromise
  ),
};
