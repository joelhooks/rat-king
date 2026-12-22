import { Clock, Config, DateTime, Effect, Option, Schema } from "effect";

import { rates } from "../../cf-measure/cost.ts";
import { bucket, demand, stop, worker } from "./cloud.ts";
import type { Cloud } from "./cloud.ts";

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const Rows = <A>(row: Schema.Decoder<A>) =>
  Schema.Struct({ rows: Schema.Array(row) });

const Trigger = Schema.Struct({
  cron: Schema.String,
  datetime: Schema.String,
  status: Schema.String,
});

const Operation = Schema.Struct({
  dimensions: Schema.Struct({
    actionType: Schema.String,
    datetimeMinute: Schema.String,
  }),
  sum: Schema.Struct({ requests: Count }),
});

const Invocation = Schema.Struct({
  dimensions: Schema.Struct({
    datetimeMinute: Schema.String,
    source: Schema.String,
    status: Schema.String,
  }),
  sum: Schema.Struct({ errors: Count, requests: Count }),
});

export interface Evidence {
  readonly invocations: readonly (typeof Invocation.Type)[];
  readonly now: number;
  readonly operations: readonly (typeof Operation.Type)[];
  readonly triggers: readonly (typeof Trigger.Type)[];
}

const succeeded = (status: string) =>
  ["ok", "success"].includes(status.toLowerCase());

const settledMinutes = Array.from({ length: 12 }, (_, index) => index + 4);

export const proveCron = (evidence: Evidence) => {
  const ago = (time: string) =>
    Math.floor(evidence.now / 60_000) - Math.floor(Date.parse(time) / 60_000);

  const inWindow = (time: string) => ago(time) >= 0 && ago(time) <= 15;

  const triggers = evidence.triggers.filter(
    (row) => row.cron.trim() === "* * * * *" && inWindow(row.datetime)
  );

  const passes = evidence.invocations.filter(
    (row) =>
      row.dimensions.source.toLowerCase() === "cron" &&
      inWindow(row.dimensions.datetimeMinute)
  );

  if (
    triggers.some((row) => !succeeded(row.status)) ||
    passes.some(
      (row) => !succeeded(row.dimensions.status) || row.sum.errors > 0
    )
  ) {
    return Effect.fail(stop("A scheduled pass failed in the last 15 minutes"));
  }

  const ran = new Set(
    passes
      .filter((row) => row.sum.requests > 0)
      .map((row) => ago(row.dimensions.datetimeMinute))
  );

  const listed = new Set(
    evidence.operations
      .filter(
        (row) =>
          /^listobjects(?:v2)?$/iu.test(row.dimensions.actionType) &&
          row.sum.requests > 0
      )
      .map((row) => ago(row.dimensions.datetimeMinute))
  );

  const fired = new Set(triggers.map((row) => ago(row.datetime)));

  const missing = settledMinutes.filter(
    (minute) => !((ran.has(minute) || fired.has(minute)) && listed.has(minute))
  );

  return missing.length === 0
    ? Effect.succeed(["CRON_PASS 12 of 12 settled minutes ran and listed R2"])
    : Effect.fail(
        stop(`No proven scheduled pass ${missing.join(", ")} minutes ago`)
      );
};

const rows = <A>(found: Option.Option<readonly A[]>) =>
  Option.getOrElse(found, () => []);

export const cron = Effect.fn("Drill.cron")(function* cron(cloud: Cloud) {
  const now = yield* Clock.currentTimeMillis;
  const period = `datetime_geq:"${iso(now - 1_200_000)}",datetime_leq:"${iso(now)}"`;

  const script = `filter:{${period},scriptName:"${worker}"}`;

  const read = <A>(fields: string, row: Schema.Decoder<A>) =>
    cloud.graph(`rows:${fields}`, Rows(row)).pipe(
      Effect.map((answer) => answer.rows),
      Effect.option
    );

  const triggers = yield* read(
    `workersInvocationsScheduled(limit:100,${script}){cron status datetime}`,
    Trigger
  );

  const operations = yield* read(
    `r2OperationsAdaptiveGroups(limit:1000,filter:{${period},bucketName:"${bucket}"}){dimensions{actionType datetimeMinute} sum{requests}}`,
    Operation
  );

  let invocations = Option.none<readonly (typeof Invocation.Type)[]>();

  for (const source of ["requestSource", "eventType"]) {
    if (Option.isNone(invocations)) {
      invocations = yield* read(
        `workersInvocationsAdaptive(limit:1000,${script}){dimensions{datetimeMinute status source:${source}} sum{requests errors}}`,
        Invocation
      );
    }
  }

  return yield* proveCron({
    invocations: rows(invocations),
    now,
    operations: rows(operations),
    triggers: rows(triggers),
  });
});

const Usage = Schema.Struct({
  objects: Schema.Array(
    Schema.Struct({
      dimensions: Schema.Struct({ actionType: Schema.String }),
      sum: Schema.Struct({ requests: Count }),
    })
  ),
  rpc: Schema.Array(
    Schema.Struct({ sum: Schema.Struct({ errors: Count, requests: Count }) })
  ),
  sql: Schema.Array(
    Schema.Struct({
      sum: Schema.Struct({
        duration: Count,
        rowsRead: Count,
        rowsWritten: Count,
      }),
    })
  ),
  worker: Schema.Array(
    Schema.Struct({
      sum: Schema.Struct({ cpuTimeUs: Count, errors: Count, requests: Count }),
    })
  ),
});

const total = <Row extends { readonly sum: object }>(
  counted: readonly Row[],
  read: (sum: Row["sum"]) => number
) => counted.reduce((sum, row) => sum + read(row.sum), 0);

const r2 = { classA: 4.5, classB: 0.36, cpuMs: 0.02 };

const classA = /^(?:CopyObject|ListObjects(?:V2)?|PutObject)$/iu;

const classB = /^(?:GetObject|HeadBucket|HeadObject)$/iu;

const free = /^DeleteObjects?$/iu;

export const price = Effect.fn("Drill.price")(function* price(
  usage: typeof Usage.Type,
  cuts: number
) {
  const unknown = usage.objects.filter(
    ({ dimensions: { actionType } }) =>
      ![classA, classB, free].some((kind) => kind.test(actionType))
  );

  yield* demand(unknown.length === 0, "Unpriced R2 operation");

  const operations = (kind: RegExp) =>
    total(
      usage.objects.filter((row) => kind.test(row.dimensions.actionType)),
      (sum) => sum.requests
    );

  const meters = {
    classA: operations(classA),
    classB: operations(classB),
    cpuMs: total(usage.worker, (sum) => sum.cpuTimeUs) / 1000,
    durationGbSeconds: total(usage.sql, (sum) => sum.duration),
    rowsRead: total(usage.sql, (sum) => sum.rowsRead),
    rowsWritten: total(usage.sql, (sum) => sum.rowsWritten),
    rpc: total(usage.rpc, (sum) => sum.requests),
    worker: total(usage.worker, (sum) => sum.requests),
  };

  yield* demand(
    meters.rpc >= cuts &&
      meters.rowsWritten > 0 &&
      meters.classA > 0 &&
      meters.classB > 0 &&
      meters.worker > 0,
    "Missing meters: wait for analytics, or check the namespace"
  );

  const micro =
    meters.classA * r2.classA +
    meters.classB * r2.classB +
    meters.cpuMs * r2.cpuMs +
    meters.worker * rates.workerRequests.perMillion +
    meters.rpc * rates.doRequests.perMillion +
    meters.durationGbSeconds * rates.durationGbSeconds.perMillion +
    meters.rowsRead * rates.rowsRead.perMillion +
    meters.rowsWritten * rates.rowsWritten.perMillion;

  return { meters, micro, perCut: micro / cuts };
});

export const cost = Effect.fn("Drill.cost")(function* cost(
  cloud: Cloud,
  from: number,
  window: { readonly cuts: number; readonly minutes: number }
) {
  const namespace = yield* Config.String("REPLICA_AUTH_NAMESPACE").pipe(
    Effect.mapError(() => stop("Set REPLICA_AUTH_NAMESPACE"))
  );

  const to = from + window.minutes * 60_000;
  yield* demand(
    /^[0-9a-f]{32}$/iu.test(namespace) &&
      window.minutes >= 2 &&
      window.minutes <= 60 &&
      window.cuts >= 1 &&
      to <= (yield* Clock.currentTimeMillis),
    "Pass 2 to 60 minutes that have already ended, and at least one cut"
  );

  const time = `datetime_geq:"${iso(from)}",datetime_lt:"${iso(to)}"`;
  const cells = `limit:10000,filter:{${time},namespaceId:"${namespace}"}`;

  const usage = yield* cloud.graph(
    `worker:workersInvocationsAdaptive(limit:10000,filter:{${time},scriptName:"${worker}"}){sum{requests errors cpuTimeUs}}
rpc:durableObjectsInvocationsAdaptiveGroups(${cells}){sum{requests errors}}
sql:durableObjectsPeriodicGroups(${cells}){sum{duration rowsRead rowsWritten}}
objects:r2OperationsAdaptiveGroups(limit:10000,filter:{${time},bucketName:"${bucket}"}){dimensions{actionType} sum{requests}}`,
    Usage
  );

  const { meters, micro, perCut } = yield* price(usage, window.cuts);

  return [
    `WINDOW ${iso(from)} ${iso(to)}`,
    `METERS ${JSON.stringify(meters)}`,
    `GROSS_MICRO_USD ${micro.toFixed(2)} PER_CUT ${perCut.toFixed(2)}`,
  ];
});
