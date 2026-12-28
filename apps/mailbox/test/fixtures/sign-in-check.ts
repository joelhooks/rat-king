/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Durable Object callbacks. */
import { DurableObject } from "cloudflare:workers";
import { Effect } from "effect";

import { AuthTokens as ProductionAuthTokens } from "../../src/auth-tokens.ts";
import type { Bindings } from "../../src/bindings.ts";
import { byExpiryName } from "../../src/replica.ts";
import { trafficDid } from "../../src/traffic-store.ts";
import { clock } from "./subscribe-ping-mailbox.ts";
import type { FixtureBindings } from "./subscribe-ping-mailbox.ts";

export const SIGN_IN_MS = 5000;

export const outcomes = [
  "accepted",
  "check answers late",
  "check breaks",
  "check never answers",
  "garbage",
  "lease moves meanwhile",
  "new table breaks",
  "nothing said",
  "old table breaks",
  "only the mailbox knows the key",
  "someone else",
  "stored key unreadable",
  "time runs out",
  "token used before",
] as const;

export type Outcome = (typeof outcomes)[number];

interface Check {
  asked: boolean;
  asleep: number;
  closeUnheard: boolean;
  givenUp: boolean;
  silent: "everyone" | "journal" | "nobody";
  outcome: Outcome;
}

export const check: Check = {
  asked: false,
  asleep: 0,
  closeUnheard: false,
  givenUp: false,
  outcome: "accepted",
  silent: "nobody",
};

export const until = (done: () => boolean) =>
  Effect.sleep("2 millis").pipe(Effect.repeat({ until: done }));

export const turningAway = (
  tokens: FixtureBindings["AUTH_TOKENS"],
  service: string
): FixtureBindings["AUTH_TOKENS"] => ({
  get: tokens.get.bind(tokens),
  getByName: (name) => {
    const broken =
      name === byExpiryName(service) ? "new table breaks" : "old table breaks";

    if (check.outcome === "check breaks" || check.outcome === broken) {
      throw new Error("overloaded");
    }

    return tokens.getByName(name);
  },
  idFromName: tokens.idFromName.bind(tokens),
  idFromString: tokens.idFromString.bind(tokens),
  jurisdiction: tokens.jurisdiction.bind(tokens),
  newUniqueId: tokens.newUniqueId.bind(tokens),
});

export const SILENT = "did:web:silent-";

export const silenced = (boxes: Bindings["MAILBOX"]): Bindings["MAILBOX"] => ({
  get: boxes.get.bind(boxes),
  getByName: (name) =>
    boxes.getByName(
      check.silent === "everyone" ||
        (check.silent === "journal" && name === trafficDid)
        ? `${SILENT}${(check.asleep += 1)}.example.invalid`
        : name
    ),
  idFromName: boxes.idFromName.bind(boxes),
  idFromString: boxes.idFromString.bind(boxes),
  jurisdiction: boxes.jurisdiction.bind(boxes),
  newUniqueId: boxes.newUniqueId.bind(boxes),
});

export class AuthTokens extends DurableObject<FixtureBindings> {
  private readonly table = new ProductionAuthTokens(this.ctx, this.env);

  consume(issuer: string, jti: string, exp: number, now: number) {
    return this.table.consume(issuer, jti, exp, now);
  }

  consumeByExpiry(issuer: string, jti: string, exp: number, now: number) {
    const { outcome } = check;

    check.asked = true;

    return Effect.runPromise(
      Effect.gen({ self: this }, function* answer() {
        if (outcome === "check never answers" || outcome === "time runs out") {
          yield* until(() => check.givenUp);
        }

        if (outcome === "check answers late") {
          clock.at += SIGN_IN_MS;
        }

        if (outcome === "lease moves meanwhile") {
          yield* Effect.promise(() =>
            this.env.MAILBOX.getByName(issuer).replaceLeaseUnannounced()
          );
        }

        return this.table.consumeByExpiry(issuer, jti, exp, now);
      })
    );
  }
}
