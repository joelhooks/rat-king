import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Schema } from "effect";
import * as fc from "fast-check";
import type { Command } from "fast-check";
import { describe, expect } from "vitest";

import {
  CLIENT_DRIFT_MS,
  CLIENT_VERSIONS_STALE_MS,
  ClientHolds,
  ClientHostVersion,
  ClientStatus,
  ClientVersionsFact,
  clientDriftReading,
  clientsLine,
  collectClientVersions,
  trackClientHolds,
} from "../../../stacks/nest/alarm-clients.ts";
import type {
  ClientHoldsValue,
  ClientHostVersionValue,
  ClientStatusValue,
  ClientVersionsValue,
} from "../../../stacks/nest/alarm-clients.ts";
import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import { epoch, integer, positive } from "./nest-rule-generators.ts";

const shas = ["a", "b", "c"].map((letter) => letter.repeat(40));

const target = shas[0] ?? "";

const snapshot = (
  now: number,
  hosts: readonly ClientHostVersionValue[],
  window: string | null = null
): ClientVersionsValue => ({
  generatedAt: now,
  hosts,
  target,
  version: 1,
  window,
});

const evidenceOf = (reading: ReturnType<typeof clientDriftReading>) =>
  reading.status === "firing" ? reading.evidence : "";

const healthy: typeof AlarmFacts.Type = {
  cacheBreaches: [],
  deploy: null,
  deployKnown: true,
  digest: "ok",
  doctor: true,
  entered: null,
  health: 200,
  measurementFailed: false,
  quarantinedHour: 0,
  readers: null,
  receipts: [],
  receiptsKnown: true,
  slots: { free: 100, max: 100 },
};

describe("client.drift reading", () => {
  it("is off when no client-versions path is configured", () => {
    expect(clientDriftReading(undefined, undefined, 0)).toEqual({
      status: "off",
    });
    expect(clientsLine(undefined, 0)).toBeUndefined();
  });

  it.prop(
    "never reaches critical, whatever the snapshot, streaks or clock",
    [ClientVersionsFact, Schema.UndefinedOr(ClientHolds), epoch],
    ([fact, holds, now]) => {
      const reading = clientDriftReading(
        fact,
        trackClientHolds(holds, fact),
        now
      );

      expect(reading.status === "firing" ? reading.severity : "warn").toBe(
        "warn"
      );
    }
  );

  it.prop(
    "a missing, unreadable or stale file reads unknown; a 15-minute-old file still counts",
    [epoch, positive, ClientVersionsFact],
    ([now, extra, fact]) => {
      expect(clientDriftReading("missing", undefined, now).status).toBe(
        "unknown"
      );
      expect(clientDriftReading("unreadable", undefined, now).status).toBe(
        "unknown"
      );

      if (fact === "missing" || fact === "unreadable") {
        return;
      }

      const stale = {
        ...fact,
        generatedAt: now - CLIENT_VERSIONS_STALE_MS - extra,
      };

      const edge = { ...fact, generatedAt: now - CLIENT_VERSIONS_STALE_MS };

      expect(clientDriftReading(stale, undefined, now).status).toBe("unknown");
      expect(clientDriftReading(edge, undefined, now).status).not.toBe(
        "unknown"
      );
    }
  );

  it.prop(
    "hosts at the target or ahead of it never warn, however old their status",
    [Schema.Array(ClientHostVersion), epoch, Schema.Boolean],
    ([hosts, now, ahead]) => {
      const current = hosts.map((host): ClientHostVersionValue =>
        ahead
          ? { ...host, since: 0, status: "ahead" }
          : { ...host, sha: target, since: 0 }
      );

      expect(
        clientDriftReading(snapshot(now, current), undefined, now)
      ).toEqual({ status: "ok" });
    }
  );

  it.prop(
    "a host behind the target warns only after 30 minutes and never inside a window",
    [
      epoch,
      integer(0, CLIENT_DRIFT_MS),
      positive,
      ClientStatus,
      Schema.NullOr(Schema.Literals(shas.slice(1))),
    ],
    ([now, within, beyond, status, sha]) => {
      if (status === "ahead") {
        return;
      }

      const host = (age: number): ClientHostVersionValue => ({
        host: "host-b",
        sha,
        since: now - age,
        status,
        target,
      });

      const late = host(CLIENT_DRIFT_MS + beyond);

      for (const age of [within, CLIENT_DRIFT_MS]) {
        expect(
          clientDriftReading(snapshot(now, [host(age)]), undefined, now)
        ).toEqual({ status: "ok" });
      }

      const fired = clientDriftReading(snapshot(now, [late]), undefined, now);

      expect(fired).toMatchObject({ severity: "warn", status: "firing" });
      expect(evidenceOf(fired)).toContain("host-b behind aaaaaaa");
      expect(
        clientDriftReading(snapshot(now, [late], "backup"), undefined, now)
      ).toEqual({ status: "ok" });
    }
  );
});

const Operation = Schema.Struct({
  host: Schema.Literals(["host-a", "host-b"]),
  status: Schema.Union([ClientStatus, Schema.Literal("gone")]),
  target: Schema.Literals(shas),
});

interface Model {
  readonly fleet: Map<string, ClientHostVersionValue>;
  readonly streaks: Map<string, string[]>;
}

interface Real {
  holds: ClientHoldsValue | undefined;
}

const bad = new Set<ClientStatusValue>(["held", "refused", "rolled-back"]);

const clean = new Set<ClientStatusValue>(["ok", "ahead"]);

const step = (op: typeof Operation.Type): Command<Model, Real> => ({
  check: () => true,
  run: (model, real) => {
    const now = 1_800_000_000_000;

    if (op.status === "gone") {
      model.fleet.delete(op.host);
    } else {
      model.fleet.set(op.host, {
        host: op.host,
        sha: target,
        since: now,
        status: op.status,
        target: op.target,
      });

      const seen = model.streaks.get(op.host) ?? [];

      if (clean.has(op.status)) {
        model.streaks.delete(op.host);
      } else if (bad.has(op.status)) {
        model.streaks.set(
          op.host,
          seen.at(-1) === op.target ? seen : [...seen, op.target]
        );
      }
    }

    const fact = snapshot(now, [...model.fleet.values()]);

    real.holds = trackClientHolds(real.holds, fact);

    const reading = clientDriftReading(fact, real.holds, now);

    const repeated = [...model.streaks].filter(
      ([host, targets]) => targets.length >= 2 && model.fleet.has(host)
    );

    if (repeated.length === 0) {
      expect(reading).toEqual({ status: "ok" });

      return;
    }

    expect(reading.status).toBe("firing");

    for (const [host, targets] of repeated) {
      expect(evidenceOf(reading)).toContain(
        `${host} held or refused on ${targets.length} targets in a row, now ${model.fleet.get(host)?.status}`
      );
    }
  },
  toString: () => JSON.stringify(op),
});

it.prop(
  "held, refused or rolled back on two different targets in a row warns until a clean ok or ahead, and a host missing from the snapshot keeps its streak",
  [Arbitrary.schema(Schema.Array(Operation).check(Schema.isMaxLength(40)))],
  ([operations]) => {
    fc.modelRun(
      () => ({
        model: { fleet: new Map(), streaks: new Map() },
        real: { holds: undefined },
      }),
      operations.map(step)
    );
  },
  { arbitrary: { runs: 300, seed: 20_261_129 } }
);

describe("client.drift wiring", () => {
  it("observeAlarms reads the snapshot and keeps the hold streak in source state", () => {
    const now = 1_800_000_000_000;

    const held = (sha: string) =>
      snapshot(now, [
        {
          heldReason: "smoke: import",
          host: "host-c",
          sha: null,
          since: now,
          status: "held",
          target: sha,
        },
      ]);

    const first = observeAlarms(
      emptySources,
      { ...healthy, clientVersions: held(shas[1] ?? "") },
      now
    );

    const second = observeAlarms(
      first.sources,
      { ...healthy, clientVersions: held(shas[2] ?? "") },
      now
    );

    expect(first.readings["client.drift"]).toEqual({ status: "ok" });
    expect(second.readings["client.drift"]).toMatchObject({
      evidence:
        "host-c held or refused on 2 targets in a row, now held (smoke: import)",
      status: "firing",
    });
    expect(second.sources.clientHolds).toEqual({
      "host-c": { count: 2, target: shas[2] },
    });
  });

  it("renders the digest clients line", () => {
    const now = 1_800_000_000_000;

    const line = clientsLine(
      {
        generatedAt: now,
        hosts: [
          { host: "host-a", sha: target, since: now, status: "ok", target },
          { host: "host-b", sha: target, since: now, status: "ok", target },
          {
            heldReason: "smoke: import",
            host: "host-c",
            sha: null,
            since: now,
            status: "held",
            target,
          },
        ],
        target: `8db0f2a${"0".repeat(33)}`,
        version: 1,
      },
      now
    );

    expect(line).toBe(
      "clients: T 8db0f2a; host-a ok, host-b ok, host-c held (smoke: import)"
    );
  });

  it.effect(
    "collection maps an absent file to missing and a malformed one to unreadable",
    () =>
      Effect.gen(function* collect() {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = `${dir}/client-versions.json`;

        expect(yield* collectClientVersions(file)).toBe("missing");

        yield* fs.writeFileString(file, "{");
        expect(yield* collectClientVersions(file)).toBe("unreadable");

        const valid = snapshot(1_800_000_000_000, []);

        yield* fs.writeFileString(file, JSON.stringify(valid));
        expect(yield* collectClientVersions(file)).toEqual(valid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
});
