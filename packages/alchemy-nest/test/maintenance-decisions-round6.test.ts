import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  deliverMaintenance,
  ingestMaintenance,
  maintenanceStatusRows,
} from "../../../stacks/nest/maintenance-inbox.ts";

const hour = 3_600_000;

const now = 1_800_000_000_000;

const id = (issued: number, index: number) =>
  `${(BigInt(issued) * 1_000_000n).toString().padStart(20, "0")}-${index.toString(16).padStart(32, "0")}`;

const stamp = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

const delta = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const options = { arbitrary: { runs: 24 } };

const fixture = Effect.gen(function* maintenanceFixture() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const path = `${directory}/requests`;
  yield* fs.makeDirectory(path, { mode: 0o750 });
  const parent = yield* fs.lstat(path);
  yield* TestClock.setTime(now);

  const config = {
    alarmGid: Option.getOrThrow(parent.gid),
    desk: "desk-fixture",
    directory,
    inbox: { operatorUid: Option.getOrThrow(parent.uid), path },
    instances: ["fixture"],
  };

  const drop = (
    index: number,
    fields: Readonly<Record<string, string | number>> = {},
    issued = now,
    format: (json: string) => string = (json) => json
  ) => {
    const key = id(issued, index);

    return fs.writeFileString(
      `${path}/${key}.json`,
      format(
        JSON.stringify({
          action: "start",
          id: key,
          instance: "fixture",
          owner: "operator",
          reason: "planned work",
          until: stamp(now + hour),
          ...fields,
        })
      ),
      { mode: 0o640 }
    );
  };

  return {
    config,
    drop,
    fs,
    ingest: ingestMaintenance(config),
    rows: maintenanceStatusRows(directory, now),
  };
});

const padBytes = (size: number) => (json: string) =>
  `${json}${" ".repeat(size - new TextEncoder().encode(json).length)}`;

it.effect.prop(
  "the ingress limit admits exactly 4096 bytes, not 4096 UTF-16 code units",
  [delta],
  ([n]) =>
    Effect.gen(function* exactWireLimit() {
      const { drop, ingest, rows } = yield* fixture;

      yield* drop(n, { reason: "🧪" }, now, padBytes(4096));
      yield* drop(n + 1, { reason: "🧪" }, now, padBytes(4097));
      yield* ingest;
      expect((yield* rows).requests).toEqual([
        expect.objectContaining({ decision: "applied", id: id(now, n) }),
        expect.objectContaining({ decision: "refused", id: id(now, n + 1) }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "temporary preparation failure spends at most four slots and puts attempted notices behind untouched ones",
  [delta],
  ([n]) =>
    Effect.gen(function* fairDelivery() {
      const { config, drop, ingest } = yield* fixture;
      const indexes = Array.from({ length: 8 }, (_unused, i) => n + i);

      for (const index of indexes.toReversed()) {
        yield* drop(index);
      }

      yield* ingest;
      const attempted: string[] = [];

      const deliver = deliverMaintenance(config.directory, {
        prepare: (text) =>
          Effect.sync(() => {
            attempted.push(text);
          }).pipe(Effect.andThen(Effect.fail("temporary fixture outage"))),
        send: () => Effect.die("No receipt was prepared"),
        unavailable: Effect.void,
      });

      yield* deliver;
      expect(attempted).toHaveLength(4);
      yield* TestClock.adjust(n);
      yield* deliver;
      expect(attempted.map((text) => text.slice(-54, -1))).toEqual(
        indexes.map((index) => id(now, index))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "operator drops accept a deadline exactly four hours out, but cannot borrow extra time",
  [delta],
  ([n]) =>
    Effect.gen(function* deadlineLimit() {
      const { drop, ingest, rows } = yield* fixture;
      yield* drop(n, { until: stamp(now + 4 * hour) });
      yield* drop(n + 1, { until: stamp(now + 4 * hour + n) });
      yield* ingest;
      const view = yield* rows;
      expect(view.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            decision: "applied",
            id: id(now, n),
            until: now + 4 * hour,
          }),
          expect.objectContaining({ decision: "refused", id: id(now, n + 1) }),
        ])
      );
      expect(view.windows).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "four-hour-old request IDs remain eligible at the boundary but not before it",
  [delta],
  ([n]) =>
    Effect.gen(function* issuedLimit() {
      const { drop, ingest, rows } = yield* fixture;
      yield* drop(n, {}, now - 4 * hour);
      yield* drop(n + 1, {}, now - 4 * hour - n);
      yield* ingest;
      const view = yield* rows;
      expect(view.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            decision: "applied",
            id: id(now - 4 * hour, n),
          }),
          expect.objectContaining({
            decision: "refused",
            id: id(now - 4 * hour - n, n + 1),
          }),
        ])
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "the inbox treats optional ISO fractional digits as scale, not whole milliseconds",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })),
    Schema.Literals([0, 1, 2]),
  ],
  ([digit, zeros]) =>
    Effect.gen(function* fractionScale() {
      const { drop, ingest, rows } = yield* fixture;
      const until = `${stamp(now + hour).slice(0, -4)}${digit}${"0".repeat(zeros)}Z`;
      yield* drop(digit, { until });
      yield* ingest;
      expect((yield* rows).windows).toEqual([
        expect.objectContaining({ until: now + hour + digit * 100 }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "an extra drop field cannot be discarded while still granting a maintenance window",
  [delta],
  ([n]) =>
    Effect.gen(function* exactWire() {
      const { drop, ingest, rows } = yield* fixture;
      yield* drop(n, { extra: n });
      yield* ingest;
      expect(yield* rows).toMatchObject({
        requests: [{ decision: "refused", id: id(now, n) }],
        windows: [],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "a refused mismatched ID cannot attribute the request to its named owner",
  [delta],
  ([n]) =>
    Effect.gen(function* untrustedAttribution() {
      const { drop, ingest, rows } = yield* fixture;
      yield* drop(n, { id: id(now, n + 1) });
      yield* ingest;
      const view = yield* rows;
      expect(view.requests).toHaveLength(1);
      expect(view.requests[0]).not.toHaveProperty("owner");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "a different operator's later end cannot veto a start for the same instance",
  [delta],
  ([n]) =>
    Effect.gen(function* separateOwners() {
      const { drop, ingest, rows } = yield* fixture;
      yield* drop(n);
      yield* drop(n + 1, { action: "end", owner: "another-operator" });
      yield* ingest;
      const view = yield* rows;
      expect(view.windows).toEqual([
        expect.objectContaining({ id: id(now, n), owner: "operator" }),
      ]);
      expect(view.windows[0]?.ended).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "the desk's later end vetoes an earlier start without needing the requesting owner",
  [delta],
  ([n]) =>
    Effect.gen(function* deskCancellation() {
      const { config, drop, ingest, rows } = yield* fixture;
      yield* drop(n);
      yield* drop(n + 1, { action: "end", owner: config.desk });
      yield* ingest;
      const view = yield* rows;
      expect(view.requests).toEqual([
        expect.objectContaining({ decision: "refused" }),
        expect.objectContaining({ decision: "refused" }),
      ]);
      expect(view.windows).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "the 16-decision pass budget leaves later final drops for another pass",
  [delta, Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 }))],
  ([n, extra]) =>
    Effect.gen(function* boundedPass() {
      const { drop, ingest, rows } = yield* fixture;
      yield* Effect.forEach(
        Array.from({ length: 16 + extra }, (_, i) => n + i).toReversed(),
        (index) => drop(index, { instance: "unlisted" }),
        { discard: true }
      );
      yield* ingest;
      expect(
        (yield* rows).requests.map(({ id: key }) => key).toSorted()
      ).toEqual(Array.from({ length: 16 }, (_, i) => id(now, n + i)));
      yield* ingest;
      expect((yield* rows).requests).toHaveLength(16 + extra);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);

it.effect.prop(
  "a disappeared future drop is removed from deferred status instead of staying on the desk",
  [delta],
  ([n]) =>
    Effect.gen(function* deferredRemoval() {
      const { config, drop, fs, ingest, rows } = yield* fixture;
      yield* drop(n, {}, now + n);
      yield* ingest;
      expect((yield* rows).requests).toEqual([
        { decision: "deferred", delivery: null, id: id(now + n, n) },
      ]);
      yield* fs.remove(`${config.inbox.path}/${id(now + n, n)}.json`);
      yield* ingest;
      expect((yield* rows).requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  options
);
