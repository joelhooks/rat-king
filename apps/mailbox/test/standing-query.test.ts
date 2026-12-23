import { it } from "@effect/vitest";
import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import type * as RuntimeLease from "@rat-king/lexicon/runtime.lease";
import * as Release from "@rat-king/lexicon/runtime.releaseLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import {
  Clock,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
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

const publicDocument = (id: string, key = "cached"): PublicDocument => ({
  authentication: [`${id}#${key}`],
  id,
  keyAgreement: [],
  verificationMethod: [],
});

const directory = (
  store: Layer.Layer<IssuerStore>,
  options: {
    readonly documents?: readonly PublicDocument[];
    readonly reserved?: readonly string[];
    readonly views?: string;
  } = {}
) => {
  const {
    documents = [],
    reserved = [],
    views = "names,retired,snapshot",
  } = options;

  const omissions = new Map<string, number>();

  return Effect.fn("StandingTest.query")(function* query(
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
      omissions,
      policy: {
        config: Option.some({ didTemplate: template, reserved }),
        operators: [],
        staticDids: new Set(documents.map(({ id }) => id)),
      },
      request: { input: undefined, method: "GET", nsid, params },
      store,
      views: projectionViews(views),
    });

    expect(result.status).toBe(200);

    return result.body;
  });
};

const Step = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["hold", "release", "retire"]),
    push: Schema.Literals(["lands", "fails"]),
  }),
  Schema.Struct({ kind: Schema.Literal("retry") }),
  Schema.Struct({
    kind: Schema.Literal("wait"),
    ms: Schema.Literals([1, LEASE_MS / 2, LEASE_MS - 1, LEASE_MS]),
  }),
]);

interface Standing {
  readonly at: number;
  readonly expiresAt: number;
  readonly retired: boolean;
}

interface Model {
  expiresAt: number;
  lease?: RuntimeLease.MainValue;
  now: number;
  published?: Standing;
  retired: boolean;
  unpublished?: Standing;
  version: number;
}

const modelStatus = ({ now, published }: Model) => {
  if (published === undefined) {
    return "notFound";
  }

  if (published.retired) {
    return "retired";
  }

  return published.expiresAt > now ? "live" : "idle";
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

const deliver = Effect.fn("StandingTest.deliver")(function* deliver(
  model: Model,
  real: Real
) {
  const push = pendingNameState(real.cell);
  expect(push === undefined).toBe(model.unpublished === undefined);

  if (push !== undefined && model.unpublished !== undefined) {
    expect(push.version).toBe(model.version);
    ackNameState(
      real.cell,
      yield* real.issuer.transaction((tx) => tx.observe(push))
    );
    model.published = model.unpublished;
    delete model.unpublished;
  }
});

const change = Effect.fn("StandingTest.change")(function* change(
  kind: "hold" | "release" | "retire",
  push: "lands" | "fails",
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
  model.unpublished = {
    at: now,
    expiresAt: model.expiresAt,
    retired: model.retired,
  };

  if (push === "lands") {
    yield* deliver(model, real);
  }
});

it.effect.prop(
  "getStanding follows the last push that landed: notFound before the first, live until that push's expiry even while renewals or a release fail to push, idle from the expiry instant, retired once enforced",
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
        const { published } = model;

        expect(answer).toEqual(
          published === undefined
            ? { did, status }
            : { did, observedAt: isoTime(published.at), status }
        );

        if (status === "live" && published !== undefined) {
          expect(model.now - published.at).toBeLessThan(LEASE_MS);
        }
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
              } else if (step.kind === "retry") {
                yield* deliver(model, real);
              } else {
                yield* change(step.kind, step.push, model, real);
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
    "held-rotated",
    "issued-rotated",
    "held-undocumented",
    "held-conflict",
    "held-badly-named",
    "held-off-template",
    "held-malformed-document",
    "held-malformed-standing",
    "held-reserved",
    "held-reserved-configured",
  ]),
  status: Schema.Literals(["live", "idle", "retired"]),
});

type RowValue = typeof Row.Type;

const configured: ReadonlySet<string> = new Set([
  "held-configured",
  "held-rotated",
  "issued-rotated",
  "held-reserved-configured",
]);

const reasons: ReadonlyMap<string, string> = new Map([
  ["held-undocumented", "no public document"],
  ["held-badly-named", "invalid name"],
  ["held-malformed-document", "malformed public document"],
  ["held-malformed-standing", "malformed standing row"],
  ["held-reserved", "reserved name with an unconfigured DID"],
]);

const unlisted: ReadonlySet<string> = new Set([
  ...reasons.keys(),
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
  const issued = origin.startsWith("issued");

  return {
    did: didOf(origin, name),
    issued,
    name,
    origin,
    status:
      origin === "issued" || origin === "held-conflict" ? "unknown" : status,
  };
};

const capture = () => {
  const omitted: unknown[] = [];

  const layer = Logger.layer([
    Logger.make(({ fiber }) => {
      const { did: omittedDid, reason } = fiber.getRef(
        References.CurrentLogAnnotations
      );

      omitted.push([omittedDid, reason]);
    }),
  ]);

  return { layer, omitted };
};

const shown = (filter: string, status: string) => {
  if (filter === "all") {
    return true;
  }

  return filter === ""
    ? status !== "retired"
    : filter.split(",").includes(status);
};

it.effect.prop(
  "projected listNames pages issued and held names in order, filters both by real standing, hides retired by default, prefers the configured document, and leaves out and logs once each held name it cannot list, whatever else is on the page; a snapshot read lists only issued names",
  {
    filter: Schema.Literals([
      "",
      "all",
      "live",
      "idle",
      "retired",
      "unknown",
      "live,idle",
    ]),
    limit: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })),
    match: Schema.Literals(["", "ALPHA/", "row-00"]),
    rows: Schema.Array(Row).check(Schema.isMaxLength(40)),
  },
  ({ filter, limit, match, rows }) =>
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
            } else if (row.origin === "held-malformed-document") {
              sql.exec(
                "UPDATE issuer_documents SET document='{' WHERE did=?",
                row.did
              );
            } else if (row.origin === "held-malformed-standing") {
              sql.exec(
                "UPDATE name_state SET retirement_json='[]' WHERE did=?",
                row.did
              );
            }
          }
        })
      ).pipe(Effect.provide(store));

      const query = directory(store, {
        documents: names
          .filter(({ origin }) => configured.has(origin))
          .map((row) => publicDocument(row.did, "configured")),
        reserved: names
          .filter(({ origin }) => origin.startsWith("held-reserved"))
          .map(({ name }) => name),
      });

      const log = capture();

      for (const snapshot of [false, true]) {
        const seen: (readonly [string, string, string])[] = [];
        let cursor: string | undefined;

        do {
          const params = { limit, snapshot };

          if (filter === "all") {
            Object.assign(params, { all: true });
          } else if (filter !== "") {
            Object.assign(params, { status: filter });
          }

          if (match !== "") {
            Object.assign(params, { match });
          }

          if (cursor !== undefined) {
            Object.assign(params, { cursor });
          }

          const page = yield* query(ListNames.Method.nsid, params).pipe(
            Effect.flatMap(
              Schema.decodeEffect(Schema.fromJsonString(ListNames.Output))
            ),
            Effect.provide(log.layer)
          );

          expect(page.names.length).toBeLessThanOrEqual(limit);
          seen.push(
            ...page.names.map(
              (entry) =>
                [
                  entry.name,
                  entry.document.authentication[0] ?? "",
                  entry.status ?? "",
                ] as const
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
                shown(filter, row.status) &&
                row.name.includes(match.toLowerCase())
            )
            .toSorted((left, right) => (left.name < right.name ? -1 : 1))
            .map((row) => [
              row.name,
              `${row.did}#${!snapshot && configured.has(row.origin) ? "configured" : "cached"}`,
              row.status,
            ])
        );
      }

      expect(log.omitted).toEqual(
        names
          .filter(
            (row) =>
              reasons.has(row.origin) &&
              (row.status !== "retired" ||
                row.origin === "held-malformed-standing") &&
              row.name.includes(match.toLowerCase())
          )
          .toSorted((left, right) => (left.name < right.name ? -1 : 1))
          .map((row) => [row.did, reasons.get(row.origin)])
      );
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "getStanding answers notFound only for a DID the issuer has no trace of; with the names view on it reads the observation, with it off it reads only the legacy retirement index, and otherwise it is unknown",
  {
    names: Schema.Boolean,
    source: Schema.Literals([
      "none",
      "registered",
      "configured",
      "cached",
      "conflict",
      "held",
      "retired-index",
    ]),
  },
  ({ names, source }) =>
    Effect.gen(function* traces() {
      const { sql } = yield* testStoreFor("did:web:issuer.example.invalid");
      const store = issuerStore(sql);
      const document = publicDocument(did);

      const state = {
        did,
        leaseExpiresAt: 2,
        leaseGeneration: 1,
        observedAt: 1,
        retirement: null,
        version: 1,
      };

      yield* IssuerStore.use((db) =>
        db.transaction((tx) => {
          if (source === "registered") {
            tx.bind(
              "team/desk",
              { did, fingerprint: "team/desk", host: "host" },
              document
            );
          } else if (source === "cached") {
            tx.cacheAuthDocument(document);
          } else if (source === "held") {
            tx.observe(state);
          } else if (source === "conflict") {
            tx.observe(state);
            tx.observe({ ...state, leaseExpiresAt: 3 });
          } else if (source === "retired-index") {
            tx.retire({ by: did, did, name: "team/desk", retiredAt: 1 });
          }
        })
      ).pipe(Effect.provide(store));

      const body = yield* directory(store, {
        documents: source === "configured" ? [document] : [],
        views: names ? "names" : "degraded",
      })(GetStanding.Method.nsid, { did });

      const known = names
        ? { held: { observedAt: isoTime(1), status: "live" } }
        : { "retired-index": { status: "retired" } };

      expect(JSON.parse(body)).toEqual({
        did,
        status: source === "none" ? "notFound" : "unknown",
        ...Object.entries(known).find(([traced]) => traced === source)?.[1],
      });
    }).pipe(Effect.scoped)
);
