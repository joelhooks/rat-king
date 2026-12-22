/* oxlint-disable typescript/promise-function-async -- The fake cells return the Effect runtime Promise directly. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Effect,
  Fiber,
  FileSystem,
  Logger,
  Path,
  Schema,
  Struct,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  applyNameTicket,
  pendingNameState,
  standingState,
} from "../src/cell-name-state.ts";
import { failure } from "../src/failure.ts";
import { writeTicket } from "../src/issuer-name-state.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import {
  NameCommand,
  NameState,
  Ticket,
  TicketOutcome,
  TicketReply,
} from "../src/name-state.ts";
import type { NameStateValue, TicketValue } from "../src/name-state.ts";
import { runNameTicket } from "../src/name-tickets.ts";
import {
  planRepair,
  repairProgress,
  repairStanding,
  repairTick,
} from "../src/rehearsal-standing.ts";
import { MailboxStore } from "../src/store.ts";
import { testStoreFor } from "./helpers.ts";

const did = "did:web:reader.example.invalid";

const issuerDid = "did:web:issuer.example.invalid";

const nextDid = "did:web:next.example.invalid";

const name = "reader";

const StateJson = Schema.fromJsonString(NameState);

const TicketJson = Schema.fromJsonString(Ticket);

const Fault = Schema.Literals(["none", "refused", "lost"]);

const Scenario = Schema.Struct({
  failures: Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: 0 })),
  issuerAt: Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 0 })),
  mailboxAt: Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 0 })),
  retired: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({
      action: Schema.Literals(["lease", "retire", "guarded", "clear"]),
      apply: Fault,
      pushed: Schema.Boolean,
      successorRetired: Schema.Boolean,
      undo: Fault,
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
});

const open = Effect.fn("Standing.open")(function* open(
  mailboxFile?: string,
  issuerFile?: string
) {
  const cell = yield* testStoreFor(did, mailboxFile);
  const index = yield* testStoreFor(issuerDid, issuerFile);
  const layer = issuerStore(index.sql);
  const issuer = yield* IssuerStore.pipe(Effect.provide(layer));
  const store = yield* MailboxStore.pipe(Effect.provide(cell.layer));
  const context = yield* Effect.context();
  // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- Exercise the real Promise RPC boundary.
  const run = Effect.runPromiseWith(context);

  const state = store.readTransaction((tx) => standingState(cell.sql, tx));

  const wire = {
    apply: "none",
    failures: 0,
    successorRetired: false,
    undo: "none",
  };

  const receive = Effect.fn("Standing.receive")(function* receive(
    json: string
  ) {
    const ticket = yield* Schema.decodeEffect(TicketJson)(json);

    const fault = ticket.opId.endsWith("/compensate") ? wire.undo : wire.apply;

    if (fault === "refused") {
      return yield* Effect.die("mailbox unreachable");
    }

    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);

    const reply = yield* store.standingTransaction(now, (tx, stage) =>
      applyNameTicket(cell.sql, tx, ticket, [{ id: did }], now, stage)
    );

    if (fault === "lost") {
      return yield* Effect.die("answer lost after commit");
    }

    return yield* Schema.encodeEffect(Schema.fromJsonString(TicketReply))(
      reply
    );
  });

  const cells = {
    getByName: (target: string) => ({
      applyStandingTicket: (json: string) => {
        expect(target).toBe(did);

        return run(receive(json));
      },
      repairStanding: (json: string) => {
        expect(target).toBe(did);

        if (wire.failures > 0) {
          wire.failures -= 1;

          return Promise.reject(new Error("mailbox unreachable"));
        }

        return run(
          repairStanding(cell.sql, json).pipe(Effect.provide(cell.layer))
        );
      },
      standing: () => {
        expect(target).toBe(nextDid);

        return Promise.resolve({
          exists: true,
          retirement: wire.successorRetired ? "{}" : undefined,
        });
      },
      standingRevision: () =>
        run(state.pipe(Effect.flatMap(Schema.encodeEffect(StateJson)))),
    }),
  };

  const observation = issuer.transaction((tx) => tx.observation(did) ?? null);

  return { cell, cells, index, issuer, layer, observation, state, store, wire };
});

const Pending = Schema.Struct({ payload: TicketJson });

const Version = Schema.Struct({ version: Schema.Int });

const Receipt = Schema.Struct({ op_id: Schema.String });

const desired = ({ command }: TicketValue) =>
  NameCommand.guards.Retire(command) ? command.retirement : null;

const targetOf = ({ compensation, expectedVersion }: TicketValue) =>
  compensation?.version ?? expectedVersion;

const overtaken = (
  ticket: TicketValue,
  issuer: NameStateValue | null,
  floor: number
) => {
  const wanted = desired(ticket);

  const own =
    ticket.compensation === undefined &&
    floor === targetOf(ticket) + 1 &&
    wanted !== null &&
    issuer?.retirement?.retiredAt === wanted.retiredAt;

  return floor > targetOf(ticket) && !own;
};

const finished = (ticket: TicketValue, successorRetired: boolean) =>
  ticket.compensation !== undefined ||
  (ticket.successorCheck !== undefined && successorRetired)
    ? (ticket.successorCheck?.previous ?? null)
    : desired(ticket);

const outcome = (
  own: NameStateValue,
  issuer: NameStateValue | null,
  floor: number,
  ticket: TicketValue | undefined,
  receipt: string | undefined,
  successorRetired: boolean
) => {
  const newest = issuer !== null && issuer.version > own.version ? issuer : own;

  if (ticket === undefined || overtaken(ticket, issuer, floor)) {
    return newest.retirement;
  }

  const target = targetOf(ticket);

  const op =
    ticket.compensation === undefined
      ? ticket.opId
      : `${ticket.opId}/compensate`;

  return own.version > target && !(own.version === target + 1 && receipt === op)
    ? own.retirement
    : finished(ticket, successorRetired);
};

type World = Effect.Success<ReturnType<typeof open>>;

const row = <A>(
  schema: Schema.ConstraintDecoder<A>,
  sql: World["cell"]["sql"],
  query: string
) =>
  Effect.forEach(sql.exec(query), (value) =>
    Schema.decodeUnknownEffect(schema)(value)
  ).pipe(Effect.map((rows) => rows.at(0)));

const predict = Effect.fn("Standing.predict")(function* predict(
  { cell, index, observation, state }: World,
  successorRetired: boolean
) {
  const own = yield* state;

  const floor =
    (yield* row(Version, index.sql, "SELECT version FROM name_state"))
      ?.version ?? 0;

  const ticket = yield* row(
    Pending,
    index.sql,
    "SELECT payload FROM pending_ops"
  );

  const receipt = yield* row(
    Receipt,
    cell.sql,
    "SELECT op_id FROM name_ticket_receipt"
  );

  const wanted = outcome(
    own,
    yield* observation,
    floor,
    ticket?.payload,
    receipt?.op_id,
    successorRetired
  );

  return { floor, own, pending: ticket !== undefined, wanted };
});

const advance = Effect.fn("Standing.advance")(function* advance(
  { cell, cells, issuer, layer, state, store, wire }: World,
  step: (typeof Scenario.Type)["steps"][number],
  index: number
) {
  yield* TestClock.adjust("61 seconds");
  Object.assign(wire, {
    apply: step.apply,
    successorRetired: step.successorRetired,
    undo: step.undo,
  });
  const { retirement: previous, version } = yield* state;

  const command =
    step.action === "clear"
      ? NameCommand.cases.Clear.make({ name })
      : NameCommand.cases.Retire.make({
          holderMayRetire: true,
          retirement: { by: did, name, retiredAt: 1000 + index },
        });

  const check =
    step.action === "guarded"
      ? ({
          did: nextDid,
          expected: "registered-unretired",
          name: "next",
          previous,
        } as const)
      : undefined;

  yield* step.action === "lease"
    ? store.standingTransaction(1000 + index, (tx) => {
        tx.setRetirement(undefined);
        tx.setLease({
          expiresAt: 1_000_000 + index,
          generation: version + 1,
          leaseId: `lease-${index}`,
        });
      })
    : runNameTicket(cells, did, command, version, check).pipe(
        Effect.provide(layer),
        Effect.ignore
      );

  const push = pendingNameState(cell.sql);

  if (step.pushed && push !== undefined) {
    yield* issuer.transaction((tx) => tx.observe(push));
  }
});

const promoted = Effect.fn("Standing.promoted")(
  function* promoted(scenario: typeof Scenario.Type) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const file = (label: string) => path.join(root, `${label}.sqlite`);
    yield* TestClock.setTime(1000);
    const primary = yield* open();
    primary.index.sql.exec(
      "INSERT INTO names VALUES (?,?,'','','')",
      name,
      did
    );

    const copy = (at: number) => {
      if (at === scenario.mailboxAt % (scenario.steps.length + 1)) {
        primary.cell.sql.exec("VACUUM INTO ?", file("mailbox-copy"));
      }

      if (at === scenario.issuerAt % (scenario.steps.length + 1)) {
        primary.index.sql.exec("VACUUM INTO ?", file("issuer-copy"));
      }
    };

    copy(0);

    for (const [index, step] of scenario.steps.entries()) {
      yield* advance(primary, step, index);
      copy(index + 1);
    }

    const replica = yield* open(file("mailbox-copy"), file("issuer-copy"));
    Object.assign(replica.wire, {
      failures: scenario.failures,
      successorRetired: scenario.retired,
    });

    const { floor, own, pending, wanted } = yield* predict(
      replica,
      scenario.retired
    );

    const entry = replica.issuer.transaction(
      (tx) => tx.retiredEntry(name)?.retiredAt
    );

    const listed = yield* entry;
    const known = (yield* replica.observation)?.retirement?.retiredAt;
    const leftover = listed === known ? undefined : listed;
    planRepair(replica.index.sql, "one");
    let remaining = -1;

    for (let tick = 0; tick < 8 && remaining !== 0; tick += 1) {
      yield* TestClock.adjust("61 seconds");
      remaining = yield* repairTick(replica.index.sql, replica.cells).pipe(
        Effect.provide(replica.layer)
      );
    }

    expect(remaining).toBe(0);
    expect([...replica.index.sql.exec("SELECT did FROM pending_ops")]).toEqual(
      []
    );

    const current = yield* replica.state;
    expect(current.retirement).toEqual(wanted);
    expect(current.version).toBeGreaterThanOrEqual(
      Math.max(own.version, floor)
    );

    const agrees = Effect.fn("Standing.agrees")(function* agrees() {
      const settled = yield* replica.state;
      expect(yield* replica.observation).toEqual(
        settled.version === 0 ? null : settled
      );
      expect(
        settled.retirement === null
          ? [leftover, ...(pending ? [undefined] : [])]
          : [settled.retirement.retiredAt]
      ).toContain(yield* entry);
    });

    yield* agrees();

    const later = { by: did, name, retiredAt: 5_000_000 };
    yield* runNameTicket(
      replica.cells,
      did,
      NameCommand.cases.Retire.make({
        holderMayRetire: true,
        retirement: later,
      })
    ).pipe(Effect.provide(replica.layer));
    expect((yield* replica.state).retirement).toEqual(later);
    yield* agrees();
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const quiet = {
  apply: "none",
  pushed: false,
  successorRetired: false,
  undo: "none",
} as const;

const rare = [
  {
    failures: 0,
    issuerAt: 1,
    mailboxAt: 3,
    retired: false,
    rule: "a mailbox that cleared its retirement after the issuer copy",
    steps: [
      { ...quiet, action: "retire" },
      { ...quiet, action: "retire" },
      { ...quiet, action: "clear" },
    ],
  },
  {
    failures: 0,
    issuerAt: 1,
    mailboxAt: 0,
    retired: true,
    rule: "a guarded retirement whose answer was lost and whose successor retired since",
    steps: [
      {
        action: "guarded",
        apply: "lost",
        pushed: true,
        successorRetired: false,
        undo: "refused",
      },
    ],
  },
  {
    failures: 0,
    issuerAt: 4,
    mailboxAt: 0,
    retired: false,
    rule: "a pending retirement that a later lease overtook",
    steps: [
      { ...quiet, action: "guarded" },
      { ...quiet, action: "retire", apply: "refused" },
      { ...quiet, action: "retire" },
      { ...quiet, action: "lease", pushed: true },
    ],
  },
  {
    failures: 0,
    issuerAt: 2,
    mailboxAt: 2,
    retired: false,
    rule: "an old retirement record that the primary also kept after the holder came back",
    steps: [
      { ...quiet, action: "retire" },
      { ...quiet, action: "lease", pushed: true },
    ],
  },
  {
    failures: 0,
    issuerAt: 2,
    mailboxAt: 1,
    retired: false,
    rule: "a mailbox copied before its holder came back",
    steps: [
      { ...quiet, action: "retire" },
      { ...quiet, action: "lease", pushed: true },
    ],
  },
  {
    failures: 0,
    issuerAt: 1,
    mailboxAt: 0,
    retired: false,
    rule: "an unfinished undo of a guarded retirement that the mailbox copy never saw",
    steps: [
      {
        action: "guarded",
        apply: "none",
        pushed: false,
        successorRetired: true,
        undo: "refused",
      },
    ],
  },
] as const satisfies readonly (typeof Scenario.Type & {
  readonly rule: string;
})[];

it.effect.each(rare)("standing agrees after a promotion with $rule", promoted);

it.effect.prop(
  "issuer and mailbox standing agree after a promotion from copies of different ages",
  { scenario: Scenario },
  ({ scenario }) => promoted(scenario),
  { arbitrary: { runs: 60 }, timeout: 120_000 }
);

const Crowd = Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 0 }));

const Few = Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 }));

const Notice = Schema.Struct({ did: Schema.String, reason: Schema.String });

const unused = () => Promise.reject(new Error("unused"));

const silence = "Mailbox did not answer within 10 seconds";

const at = (target: string, version: number) => ({
  did: target,
  leaseExpiresAt: 0,
  leaseGeneration: 0,
  observedAt: 1000,
  retirement: null,
  version,
});

// oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- Stand in for an RPC promise that never settles.
const hang = () => Effect.runPromise(Effect.never);

const answer = (target: string) =>
  Promise.resolve(
    Schema.encodeSync(Schema.fromJsonString(TicketReply))({
      outcome: TicketOutcome.cases.Applied.make({ cleared: true }),
      state: at(target, 2),
    })
  );

const groups = {
  behind: { mailbox: 2, repaired: true },
  finished: { mailbox: 1, repaired: true, ticket: "applies" },
  garbled: {
    mailbox: 1,
    reason: () => String(failure("MailboxUnavailable", 503)),
    ticket: "garbles",
  },
  guarded: {
    mailbox: 1,
    reason: () => `Error: ${nextDid} has no standing`,
    ticket: "guards",
  },
  level: { mailbox: 1 },
  mute: { mailbox: 1, reason: () => silence, ticket: "hangs" },
  noticed: { issuer: 2, mailbox: 2, repaired: true, ticket: "applies" },
  refused: {
    mailbox: 1,
    reason: (target: string) => `Error: ${target} refused`,
    ticket: "refuses",
  },
  shut: {
    mailbox: "closed",
    reason: (target: string) => `Error: ${target} is closed`,
  },
  shutTicket: {
    mailbox: "closed",
    reason: (target: string) => `Error: ${target} is closed`,
    ticket: "applies",
  },
  silent: { mailbox: "silent", reason: () => silence },
} as const satisfies Record<
  string,
  {
    readonly issuer?: number;
    readonly mailbox: number | "closed" | "silent";
    readonly reason?: (target: string) => string;
    readonly repaired?: true;
    readonly ticket?: "applies" | "garbles" | "guards" | "hangs" | "refuses";
  }
>;

const settle = Effect.fn("Standing.settle")(function* settle<A, E, R>(
  work: Effect.Effect<A, E, R>
) {
  const fiber = yield* Effect.forkChild(work);

  while (fiber.pollUnsafe() === undefined) {
    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 9 }));
    yield* TestClock.adjust("1 second");
  }

  return yield* Fiber.join(fiber);
});

it.effect.prop(
  "a repair of many mailboxes finishes every one that answers, counts only those it changed, and names each stuck one with its own reason",
  {
    behind: Crowd,
    finished: Few,
    garbled: Few,
    guarded: Few,
    level: Crowd,
    mute: Few,
    noticed: Few,
    refused: Few,
    shut: Crowd,
    shutTicket: Few,
    silent: Few,
  },
  (sizes) =>
    Effect.gen(function* crowded() {
      yield* TestClock.setTime(1000);
      const { sql } = yield* testStoreFor(issuerDid);
      const layer = issuerStore(sql);
      const issuer = yield* IssuerStore.pipe(Effect.provide(layer));

      const members = Struct.keys(groups).flatMap((label) =>
        Array.from({ length: sizes[label] }, (_, n) => ({
          issuer: 1,
          reason: undefined,
          repaired: false,
          ticket: undefined,
          ...groups[label],
          target: `did:web:${"reason" in groups[label] ? "a" : "b"}${n}.${label.toLowerCase()}.example.invalid`,
        }))
      );

      yield* issuer.transaction((tx) => {
        for (const member of members) {
          tx.observe(at(member.target, member.issuer));
        }
      });

      for (const { target, ticket } of members) {
        if (ticket !== undefined) {
          const base = {
            command: NameCommand.cases.Clear.make({ name }),
            did: target,
            expectedVersion: 1,
            opId: target,
          };

          writeTicket(
            sql,
            ticket === "guards"
              ? {
                  ...base,
                  successorCheck: {
                    did: nextDid,
                    expected: "registered-unretired",
                    name: "next",
                    previous: null,
                  },
                }
              : base,
            1000
          );
        }
      }

      planRepair(sql, "one");
      const cellOf = new Map(members.map((member) => [member.target, member]));
      const applied = new Set<string>();

      const cells = {
        getByName: (target: string) => ({
          applyStandingTicket: () => {
            switch (cellOf.get(target)?.ticket) {
              case "applies": {
                applied.add(target);

                return answer(target);
              }

              case "garbles": {
                return Promise.resolve("{}");
              }

              case "guards": {
                return answer(target);
              }

              case "hangs": {
                return hang();
              }

              case "refuses":
              case undefined: {
                return Promise.reject(new Error(`${target} refused`));
              }

              default: {
                return unused();
              }
            }
          },
          repairStanding: () => {
            const mailbox = cellOf.get(target)?.mailbox;

            if (mailbox === "silent") {
              return hang();
            }

            return mailbox === undefined || mailbox === "closed"
              ? Promise.reject(new Error(`${target} is closed`))
              : Promise.resolve(
                  Schema.encodeSync(StateJson)(
                    at(target, applied.has(target) ? 2 : mailbox)
                  )
                );
          },
          standing: () =>
            Promise.reject(new Error(`${target} has no standing`)),
          standingRevision: unused,
        }),
      };

      const named = new Map<string, string>();

      const capture = Logger.make(({ message }) => {
        const [text, detail] = [message].flat();

        if (text === "REHEARSAL_STANDING_STUCK" && Schema.is(Notice)(detail)) {
          named.set(detail.did, detail.reason);
        }
      });

      yield* settle(
        repairTick(sql, cells).pipe(
          Effect.andThen(Effect.sleep("6 seconds")),
          Effect.repeat({ times: 35 }),
          Effect.provide([layer, Logger.layer([capture])])
        )
      );

      const stuck = members.filter(({ reason }) => reason !== undefined);
      expect(repairProgress(sql)).toEqual({
        remaining: stuck.length,
        repaired: members.filter(({ repaired }) => repaired).length,
      });
      expect(named).toEqual(
        new Map(stuck.map(({ reason, target }) => [target, reason?.(target)]))
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 20 }, timeout: 120_000 }
);
