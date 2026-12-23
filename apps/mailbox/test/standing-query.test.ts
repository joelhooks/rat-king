import { it } from "@effect/vitest";
import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import type * as RuntimeLease from "@rat-king/lexicon/runtime.lease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { Clock, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  ackNameState,
  applyNameTicket,
  pendingNameState,
  standingState,
} from "../src/cell-name-state.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { routeIssuer } from "../src/issuer-runtime.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import { LeaseAuthority, leaseLayer } from "../src/lease.ts";
import { projectionViews } from "../src/list-names.ts";
import { retireCommand } from "../src/name-state.ts";
import { isoTime } from "../src/retirement.ts";
import { MailboxStore } from "../src/store.ts";
import { testStoreFor } from "./helpers.ts";
import { runModel } from "./record-retired-model.ts";

const START = 1_790_000_000_000;

const LEASE_MS = 300_000;

const template = "did:web:{agent}.pi.example.invalid";

const did = "did:web:team.desk.pi.example.invalid";

const publicDocument = (id: string): PublicDocument => ({
  authentication: [],
  id,
  keyAgreement: [],
  verificationMethod: [],
});

const directory = (
  store: Layer.Layer<IssuerStore>,
  documents: readonly PublicDocument[] = []
) =>
  Effect.fn("StandingTest.query")(function* query(
    nsid: string,
    params: Record<string, string | number | boolean>
  ) {
    const result = yield* routeIssuer({
      caller: "did:web:anyone.example.invalid",
      documents,
      mailboxes: {
        getByName: () => {
          throw new Error("a directory read opened a Mailbox");
        },
      },
      policy: {
        config: Option.some({ didTemplate: template, reserved: [] }),
        operators: [],
        staticDids: new Set(documents.map(({ id }) => id)),
      },
      request: { input: undefined, method: "GET", nsid, params },
      store,
      views: projectionViews("names,retired,snapshot"),
    });

    expect(result.status).toBe(200);

    return result.body;
  });

const Step = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["hold", "release", "retire"]) }),
  Schema.Struct({
    kind: Schema.Literal("wait"),
    ms: Schema.Literals([1, LEASE_MS / 2, LEASE_MS - 1, LEASE_MS]),
  }),
]);

interface Model {
  expiresAt: number;
  lease?: RuntimeLease.MainValue;
  now: number;
  observedAt?: number;
  retired: boolean;
  version: number;
}

const modelStatus = (model: Model) => {
  if (model.observedAt === undefined) {
    return "unknown";
  }

  if (model.retired) {
    return "retired";
  }

  return model.expiresAt > model.now ? "live" : "idle";
};

const fixture = Effect.gen(function* makeFixture() {
  const cell = yield* testStoreFor(did);
  const issuer = yield* testStoreFor("did:web:issuer.example.invalid");
  const layer = issuerStore(issuer.sql);

  return {
    cell: cell.sql,
    issuer: yield* IssuerStore.pipe(Effect.provide(layer)),
    leases: yield* LeaseAuthority.pipe(
      Effect.provide(leaseLayer.pipe(Layer.provide(cell.layer)))
    ),
    mailbox: yield* MailboxStore.pipe(Effect.provide(cell.layer)),
    query: directory(layer),
  };
});

type Real = Effect.Success<typeof fixture>;

const hold = Effect.fn("StandingTest.hold")(function* hold(
  model: Model,
  real: Real,
  now: number
) {
  const expiresAt = isoTime(now + LEASE_MS);

  if (model.lease !== undefined && model.expiresAt > now) {
    model.lease = yield* real.leases.renew(
      yield* Schema.decodeUnknownEffect(Renew.Input)({
        did,
        expiresAt,
        generation: model.lease.generation,
        leaseId: model.lease.leaseId,
      })
    );
  } else {
    model.lease = yield* real.leases.acquire(
      yield* Schema.decodeEffect(Acquire.Input)({
        did,
        expiresAt,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "standing",
        },
      })
    );
    model.retired = false;
  }

  model.expiresAt = now + LEASE_MS;
});

const release = Effect.fn("StandingTest.release")(function* release(
  model: Model,
  real: Real
) {
  yield* real.leases.release(
    yield* Schema.decodeUnknownEffect(Release.Input)({
      did,
      generation: model.lease?.generation,
      leaseId: model.lease?.leaseId,
    })
  );
  model.expiresAt = 0;
  delete model.lease;
});

const retire = Effect.fn("StandingTest.retire")(function* retire(
  model: Model,
  real: Real,
  now: number
) {
  const reply = yield* real.mailbox.standingTransaction(now, (tx, stage) =>
    applyNameTicket(
      real.cell,
      tx,
      {
        command: retireCommand(
          { by: did, name: "team/desk", retiredAt: now },
          true
        ),
        did,
        expectedVersion: standingState(real.cell, tx).version,
        opId: `retire-${model.version}`,
      },
      [{ id: did }],
      now,
      stage
    )
  );

  expect(reply.outcome._tag).toBe("Applied");
  model.retired = true;
});

const change = Effect.fn("StandingTest.change")(function* change(
  kind: "hold" | "release" | "retire",
  model: Model,
  real: Real
) {
  const now = yield* Clock.currentTimeMillis;

  yield* {
    hold: hold(model, real, now),
    release: release(model, real),
    retire: retire(model, real, now),
  }[kind];

  model.version += 1;
  model.observedAt = now;

  const push = pendingNameState(real.cell);
  expect(push?.version).toBe(model.version);

  if (push !== undefined) {
    ackNameState(
      real.cell,
      yield* real.issuer.transaction((tx) => tx.observe(push))
    );
  }
});

it.effect.prop(
  "getStanding follows the lease: unknown before the first, live through every renewal, idle from the expiry instant or the release, retired once enforced",
  { steps: Schema.Array(Step).check(Schema.isMaxLength(24)) },
  ({ steps }) =>
    Effect.gen(function* follow() {
      yield* TestClock.setTime(START);
      const real = yield* fixture;

      const verify = Effect.fn("StandingTest.verify")(function* verify(
        model: Model
      ) {
        const answer = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Json)
        )(yield* real.query(GetStanding.Method.nsid, { did }));

        const status = modelStatus(model);

        expect(answer).toEqual(
          model.observedAt === undefined
            ? { did, status }
            : { did, observedAt: isoTime(model.observedAt), status }
        );
      });

      const empty = (): Model => ({
        expiresAt: 0,
        now: START,
        retired: false,
        version: 0,
      });

      yield* verify(empty());
      yield* runModel(
        () => ({ model: empty(), real }),
        steps.map((step) => ({
          check: (model: Readonly<Model>) =>
            step.kind !== "release" || model.expiresAt > model.now,
          run: (model: Model) =>
            Effect.gen(function* take() {
              if (step.kind === "wait") {
                yield* TestClock.adjust(step.ms);
                model.now += step.ms;
              } else {
                yield* change(step.kind, model, real);
              }

              yield* verify(model);
            }),
          toString: () => JSON.stringify(step),
        }))
      );
    }).pipe(Effect.scoped)
);

const Row = Schema.Struct({
  origin: Schema.Literals([
    "issued",
    "issued-held",
    "held-cached",
    "held-configured",
    "held-undocumented",
    "held-conflict",
    "held-badly-named",
    "held-off-template",
  ]),
  status: Schema.Literals(["live", "idle", "retired"]),
});

type RowValue = typeof Row.Type;

const unlisted: ReadonlySet<string> = new Set([
  "held-undocumented",
  "held-badly-named",
  "held-off-template",
]);

const didOf = (origin: RowValue["origin"], name: string) => {
  const label = name.replaceAll("/", ".");

  return origin === "held-off-template"
    ? `did:web:${label}.other.example.invalid`
    : template.replace("{agent}", label);
};

const placed = ({ origin, status }: RowValue, index: number) => {
  const slug = `${index % 2 === 0 ? "alpha" : "beta"}/row-${String(index).padStart(3, "0")}`;
  const name = origin === "held-badly-named" ? `${slug}/deeper` : slug;
  const issued = origin === "issued" || origin === "issued-held";

  return {
    did: didOf(origin, name),
    issued,
    name,
    origin,
    status:
      origin === "issued" || origin === "held-conflict" ? "unknown" : status,
  };
};

it.effect.prop(
  "projected listNames pages issued and held names together in order with their standing; a snapshot read lists only issued names",
  {
    limit: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })),
    match: Schema.Literals(["", "ALPHA/", "row-00"]),
    rows: Schema.Array(Row).check(Schema.isMaxLength(40)),
  },
  ({ limit, match, rows }) =>
    Effect.gen(function* listing() {
      yield* TestClock.setTime(START);
      const { sql } = yield* testStoreFor("did:web:issuer.example.invalid");
      const store = issuerStore(sql);
      const names = rows.map(placed);

      yield* IssuerStore.use((db) =>
        db.transaction((tx) => {
          for (const row of names) {
            const document = publicDocument(row.did);

            if (row.issued) {
              tx.bind(
                row.name,
                { did: row.did, fingerprint: row.name, host: "host" },
                document
              );
            } else if (
              row.origin !== "held-configured" &&
              row.origin !== "held-undocumented"
            ) {
              tx.cacheAuthDocument(document);
            }

            if (row.origin === "issued") {
              continue;
            }

            const state = {
              did: row.did,
              leaseExpiresAt: row.status === "live" ? START + 1 : START,
              leaseGeneration: 1,
              observedAt: START - 1,
              retirement:
                row.status === "retired"
                  ? { by: row.did, name: row.name, retiredAt: 1 }
                  : null,
              version: 1,
            };

            tx.observe(state);

            if (row.origin === "held-conflict") {
              tx.observe({ ...state, leaseExpiresAt: 1 });
            }
          }
        })
      ).pipe(Effect.provide(store));

      const query = directory(
        store,
        names
          .filter(({ origin }) => origin === "held-configured")
          .map((row) => publicDocument(row.did))
      );

      for (const snapshot of [false, true]) {
        const seen: (readonly [string, string, string])[] = [];
        let cursor: string | undefined;

        do {
          const params = { all: true, limit, snapshot };

          if (match !== "") {
            Object.assign(params, { match });
          }

          if (cursor !== undefined) {
            Object.assign(params, { cursor });
          }

          const page = yield* query(ListNames.Method.nsid, params).pipe(
            Effect.flatMap(
              Schema.decodeEffect(Schema.fromJsonString(ListNames.Output))
            )
          );

          expect(page.names.length).toBeLessThanOrEqual(limit);
          seen.push(
            ...page.names.map(
              (entry) =>
                [entry.name, entry.document.id, entry.status ?? ""] as const
            )
          );
          ({ cursor } = page);
        } while (cursor !== undefined);

        expect(seen).toEqual(
          names
            .filter(
              (row) =>
                !unlisted.has(row.origin) &&
                (!snapshot || row.issued) &&
                row.name.includes(match.toLowerCase())
            )
            .toSorted((left, right) => (left.name < right.name ? -1 : 1))
            .map((row) => [row.name, row.did, row.status])
        );
      }
    }).pipe(Effect.scoped)
);
