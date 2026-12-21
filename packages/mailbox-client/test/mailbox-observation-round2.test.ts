import { it } from "@effect/vitest";
import { TransportFailure } from "@rat-king/lexicon/transport-failure";
import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Cause, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { clientError, MailboxClientError } from "../src/error.ts";
import { healthVerdict, readMailboxHealth } from "../src/health.ts";
import type { HealthFacts } from "../src/health.ts";
import { retryFailure } from "../src/retry-metrics.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const epoch = integer(1_700_000_000_000, 1_900_000_000_000);

const id = integer(1, 1000);

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const live = (now: number, patch: Partial<HealthFacts> = {}): HealthFacts => ({
  complete: true,
  lastAck: null,
  lease: {
    expiresAt: now + 1,
    generation: 1,
    holder: "fixture-holder",
    pane: null,
  },
  oldestWake: null,
  quietUnacked: 0,
  reader: "running",
  ...patch,
});

const wake = (at: number) => ({
  at,
  id: "fixture-wake",
  sender: "fixture-sender",
});

it.prop(
  "without a lease the health verdict reports the missing evidence even if old mail is visible",
  [epoch, id],
  ([now, age]) => {
    const facts = live(now, {
      lease: null,
      oldestWake: wake(now - 180_000 - age),
      reader: "stuck",
      unavailable: `fixture evidence ${age}`,
    });

    expect(healthVerdict(facts, now)).toBe(`unknown (fixture evidence ${age})`);
  }
);

it.prop(
  "a lease at its expiry is not healthy even when the reader and mailbox look healthy",
  [epoch, integer(0, 1000)],
  ([now, age]) => {
    const lease = {
      expiresAt: now - age,
      generation: 1,
      holder: "fixture-holder",
      pane: null,
    };

    expect(healthVerdict(live(now, { lease }), now)).toBe(
      "unknown (lease expired)"
    );
  }
);

it.prop(
  "a stuck reader under a live lease is reported ahead of overdue mail",
  [epoch, id],
  ([now, age]) => {
    expect(
      healthVerdict(
        live(now, { oldestWake: wake(now - 180_000 - age), reader: "stuck" }),
        now
      )
    ).toBe("reader stuck");
  }
);

it.prop(
  "a wake must be strictly older than three minutes before turn starvation is reported",
  [epoch, id],
  ([now, excess]) => {
    expect(
      healthVerdict(live(now, { oldestWake: wake(now - 180_000) }), now)
    ).toBe("ok");
    expect(
      healthVerdict(
        live(now, { oldestWake: wake(now - 180_000 - excess) }),
        now
      )
    ).toBe("agent not taking turns");
  }
);

it.prop(
  "quiet backlogs alone never look like missed wakes if the snapshot is otherwise healthy",
  [epoch, id],
  ([now, quietUnacked]) => {
    expect(healthVerdict(live(now, { quietUnacked }), now)).toBe("ok");
  }
);

it.prop(
  "a missing reader and an incomplete mailbox snapshot remain separate unknown reasons",
  [epoch, id],
  ([now, age]) => {
    const facts = live(now, { oldestWake: wake(now - age), reader: "unknown" });
    expect(healthVerdict(facts, now)).toBe("unknown (reader unavailable)");
    expect(healthVerdict({ ...facts, complete: false }, now)).toContain(
      "snapshot incomplete"
    );
  }
);

const postAckHealth = (quietUnacked: number, measured: boolean) =>
  readMailboxHealth(
    {
      request: () =>
        Effect.succeed({
          body: {
            complete: true,
            quietUnacked,
            ...(measured ? { wakesSinceAck: 0 } : undefined),
          },
          kind: "json",
          status: 200,
        }),
    },
    "did:web:fixture.invalid",
    "fixture-reader"
  );

it.effect.prop(
  "health distinguishes a legacy response with no post-ack evidence from a measured empty wake queue",
  [id],
  ([quietUnacked]) =>
    Effect.gen(function* postAckEvidence() {
      const legacy = yield* postAckHealth(quietUnacked, false);
      const current = yield* postAckHealth(quietUnacked, true);

      expect(legacy).not.toHaveProperty("oldestWakeSinceAck");
      expect(current.oldestWakeSinceAck).toBeNull();
    })
);

it.effect.prop(
  "health refuses a lease expiry before the service epoch instead of leaking a false valid lease",
  [integer(1, 9999)],
  ([before]) =>
    Effect.gen(function* impossibleLease() {
      const expiresAt = iso(946_684_800_000 - before);

      const error = yield* Effect.flip(
        readMailboxHealth(
          {
            request: () =>
              Effect.succeed({
                body: {
                  complete: true,
                  lease: { expiresAt, generation: 1, holder: "fixture-holder" },
                  quietUnacked: 0,
                },
                kind: "json",
                status: 200,
              }),
          },
          "did:web:fixture.invalid",
          "fixture-reader"
        )
      );

      expect(error.reason).toBe("Mailbox operation failed");
    })
);

it.prop(
  "normalizing an existing mailbox failure keeps its exact diagnosis and status",
  [integer(400, 599), id],
  ([status, n]) => {
    const error = new MailboxClientError({
      error: `Fixture-${n}`,
      reason: `reason ${n}`,
      status,
    });

    expect(clientError(error)).toBe(error);
  }
);

it.prop(
  "XRPC failure projection preserves the typed reason but never includes the raw response",
  [integer(400, 599), id, Schema.String],
  ([status, n, detail]) => {
    const error = `Fixture-${n}`;
    const message = `Failure detail: ${detail}`;
    const response = `uncopied raw response ${n}`;

    const projected = clientError(
      new XrpcFailure({ error, message, response, status })
    );

    expect(projected).toEqual(
      new MailboxClientError({ error, reason: message, status })
    );
    expect(JSON.stringify(projected)).not.toContain(response);
  }
);

it.prop(
  "timeouts and known service-auth outages are retryable without forwarding their opaque causes",
  [id],
  ([n]) => {
    const cause = new Error(`fixture-${n}`);

    const uncertain = clientError(
      new TransportFailure({
        cause,
        reason: "Service-auth HTTP connection unavailable",
      })
    );

    const other = clientError(
      new TransportFailure({ cause, reason: `Other transport failure ${n}` })
    );

    expect(clientError(new Cause.TimeoutError(cause.message))).toEqual(
      uncertain
    );
    expect(uncertain).toEqual(
      new MailboxClientError({
        error: "MailboxUnavailable",
        reason: "Mailbox connection failed",
      })
    );
    expect(other).toEqual(
      new MailboxClientError({ reason: "Mailbox operation failed" })
    );
  }
);

it.prop(
  "retry telemetry attributes timeout precedence to the active operation before a lease detail",
  [
    Schema.Literals(["acquire", "renew"]),
    Schema.Literals(["Acquire attempt timed out", "Renewal attempt timed out"]),
    Schema.Literals(["LeaseHeld", "LeaseMismatch", "MailboxUnavailable"]),
  ],
  ([operation, reason, error]) => {
    expect(retryFailure(operation, { error, reason })).toBe(
      `${operation}Timeout`
    );
  }
);

it.prop(
  "expired and mismatched lease metrics stay distinct on renew but not on acquire",
  [id, Schema.Literals(["LeaseExpired", "LeaseMismatch"])],
  ([n, error]) => {
    const failure = { error, reason: `typed refusal ${n}` };
    expect(retryFailure("renew", failure)).toBe(`renew${error}`);
    expect(retryFailure("acquire", failure)).toBe("acquireOther");
  }
);

it.prop(
  "unclassified errors do not get mislabeled as a held lease just because their text mentions one",
  [id, Schema.Literals(["acquire", "renew"])],
  ([n, operation]) => {
    expect(
      retryFailure(operation, {
        error: `Unknown${n}`,
        reason: `LeaseHeld: fixture-${n}`,
      })
    ).toBe(`${operation}Other`);
  }
);
