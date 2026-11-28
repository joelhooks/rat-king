/* oxlint-disable typescript/promise-function-async -- The in-memory cell's RPC methods return native promises. */
import { it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import { issuerStore } from "../src/issuer-store.ts";
import {
  NameCommand,
  Ticket,
  TicketOutcome,
  TicketReply,
} from "../src/name-state.ts";
import type { TicketReplyValue, TicketValue } from "../src/name-state.ts";
import { runNameTicket } from "../src/name-tickets.ts";
import type { TicketCells } from "../src/name-tickets.ts";
import { testStore } from "./helpers.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 700, minimum: 1 }));

const did = (i: number) => `did:web:cell${i}.example.invalid`;

const state = (address: string, version: number) => ({
  did: address,
  leaseExpiresAt: 0,
  leaseGeneration: 0,
  observedAt: 1000,
  retirement: null,
  version,
});

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Ticket));

const encode = Schema.encodeSync(Schema.fromJsonString(TicketReply));

const fixture = (
  i: number,
  version: number,
  expected: number | undefined,
  respond: (body: TicketValue) => string,
  revision?: string
) =>
  Effect.gen(function* wireTicket() {
    const { sql } = yield* testStore;
    const address = did(i);
    const requests: TicketValue[] = [];
    let reads = 0;

    const cell: TicketCells = {
      getByName: (target) => ({
        applyStandingTicket: (json) => {
          expect(target).toBe(address);
          const input = decode(json);
          requests.push(input);

          return Promise.resolve(respond(input));
        },
        standing: () => Promise.reject(new Error("unexpected successor check")),
        standingRevision: () => {
          reads += 1;

          return Promise.resolve(
            revision ?? JSON.stringify(state(address, version))
          );
        },
      }),
    };

    const clear = NameCommand.cases.Clear.make({ name: `fixture/row-${i}` });

    const reply = yield* runNameTicket(cell, address, clear, expected).pipe(
      Effect.provide(issuerStore(sql)),
      Effect.result
    );

    const pending = [
      ...sql.exec("SELECT op_id FROM pending_ops WHERE did=?", address),
    ];

    return { pending, reads, reply, requests };
  });

const applied = (body: TicketValue): TicketReplyValue => ({
  outcome: TicketOutcome.cases.Applied.make({ cleared: true }),
  state: state(body.did, body.expectedVersion + 1),
});

const normal = (body: TicketValue) => encode(applied(body));

it.effect.prop(
  "the explicit expected revision wins without an unnecessary cell revision read",
  [n, n],
  ([i, expected]) =>
    Effect.gen(function* explicitRevision() {
      const trial = yield* fixture(i, expected + 1, expected, normal);
      expect(trial.reads).toBe(0);
      expect(trial.requests[0]?.expectedVersion).toBe(expected);
      expect(Result.getOrThrow(trial.reply)).toEqual({
        cleared: true,
        state: state(did(i), expected + 1),
      });
      expect(trial.pending).toEqual([]);
    })
);

it.effect.prop(
  "when no expected revision is given the source revision is used once in the durable outgoing ticket",
  [n, n],
  ([i, version]) =>
    Effect.gen(function* inferredRevision() {
      const trial = yield* fixture(i, version, undefined, normal);
      expect(trial.reads).toBe(1);
      expect(trial.requests[0]?.expectedVersion).toBe(version);
      expect(Result.isSuccess(trial.reply)).toBe(true);
    })
);

it.effect.prop(
  "malformed source revision evidence prevents any provisional ticket from being sent or stored",
  [n, n],
  ([i, version]) =>
    Effect.gen(function* malformedRevision() {
      const trial = yield* fixture(
        i,
        version,
        undefined,
        normal,
        JSON.stringify({ version })
      );

      expect(Result.isFailure(trial.reply)).toBe(true);
      expect(trial.requests).toEqual([]);
      expect(trial.pending).toEqual([]);
    })
);

it.effect.prop(
  "wrong-cell reply evidence is rejected and leaves the original durable ticket pending",
  [n, n],
  ([i, version]) =>
    Effect.gen(function* wrongCell() {
      const trial = yield* fixture(i, version, version, (body) =>
        encode({ ...applied(body), state: state(did(i + 1), version + 1) })
      );

      expect(trial.reply).toMatchObject({
        failure: { error: "MailboxUnavailable", status: 503 },
      });
      expect(trial.pending).toEqual([{ op_id: trial.requests[0]?.opId }]);
    })
);

it.effect.prop(
  "typed cell refusals settle pending work while preserving their error-specific status and explanation",
  [n, Schema.Literals(["NameNotFound", "LeaseLive", "NotRetired"])],
  ([i, error]) =>
    Effect.gen(function* typedRefusal() {
      const message = `fixture refused ${i}`;

      const trial = yield* fixture(i, i, i, (body) =>
        encode({
          outcome: TicketOutcome.cases.Refused.make({ error, message }),
          state: state(body.did, i),
        })
      );

      expect(trial.reply).toMatchObject({
        failure: {
          error,
          message,
          status: error === "NameNotFound" ? 404 : 409,
        },
      });
      expect(trial.pending).toEqual([]);
    })
);

it.effect.prop(
  "a superseded cell operation is surfaced as a retryable standing change instead of a successful clear",
  [n],
  ([i]) =>
    Effect.gen(function* supersession() {
      const trial = yield* fixture(i, i, i, (body) =>
        encode({
          outcome: TicketOutcome.cases.Superseded.make({}),
          state: state(body.did, i + 1),
        })
      );

      expect(trial.reply).toMatchObject({
        failure: {
          error: "MailboxUnavailable",

          status: 503,
        },
      });
      expect(trial.pending).toEqual([]);
    })
);
