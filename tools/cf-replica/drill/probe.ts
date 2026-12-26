import { textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  Cell,
  cellKey,
  fauxCell,
  pairing,
  pendingKey,
} from "@rat-king/mailbox/replica";
import { Clock, Config, Effect, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { trafficDid } from "../../../apps/mailbox/src/traffic-store.ts";
import { demand, stop } from "./cloud.ts";
import type { Cloud } from "./cloud.ts";

const tagPattern =
  /^(?<minted>\d{13})-(?<nonce>[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u;

export type Step = "delta" | "seed";

export const mark = (transaction: number) =>
  `0000000000000001:${transaction.toString(16).padStart(16, "0")}`;

export const mint = Effect.gen(function* mint() {
  const random = yield* SecureRandom.SecureRandom;

  return `${yield* Clock.currentTimeMillis}-${yield* random.uuidV4()}`;
});

export const readTag = Effect.fn("Drill.readTag")(function* readTag(
  tag: string
) {
  const parts = tagPattern.exec(tag)?.groups;

  if (parts?.nonce === undefined) {
    return yield* stop("Pass a tag printed by plan or inspect");
  }

  return { minted: Number(parts.minted), nonce: parts.nonce };
});

const probeCell = (nonce: string) =>
  ({
    binding: "AUTH_TOKENS",
    name: `did:web:cfpreview-probe-${nonce}.test.invalid`,
  }) as const;

const digestOf = (cell: typeof Cell.Type) => textDigest(cellKey(cell));

const probeCuts = (nonce: string, sampled: number) =>
  [1, 2, 3].map((step) => {
    const cut = {
      ...probeCell(nonce),
      previous: step === 1 ? null : mark(step - 1),
      watermark: mark(step),
    };

    const tokens =
      step === 3
        ? { columns: ["invalid"], removed: [], rows: [] }
        : {
            columns: ["rowid", "issuer", "jti", "exp"],
            removed: [],
            rows: [[step, "fixture", String(step), 100]],
          };

    const body = JSON.stringify({
      ...cut,
      data: {
        tokens,
        tokens_by_expiry: {
          columns: ["rowid", "place", "issuer", "jti"],
          removed: [],
          rows: [],
        },
      },
    });

    return {
      key: pendingKey(cut),
      value: JSON.stringify({ body, digest: textDigest(body), sampled }),
    };
  });

const Standing = Schema.Struct({
  ...Cell.fields,
  alarm: Schema.NullOr(Schema.Finite),
  challenge: Schema.optional(Schema.Boolean),
  diverged: Schema.Boolean,
  sampled: Schema.Int,
  watermark: Schema.NullOr(Schema.String),
});

const Answer = Schema.fromJsonString(
  Schema.Union([
    Standing,
    Schema.Struct({ failed: Schema.String, sampled: Schema.Int }),
  ])
);

const backlog = ["pending/", "poison/", "inspect/", "challenge/"];

const quiet = (cloud: Cloud, prefixes: readonly string[]) =>
  Effect.forEach(
    prefixes,
    (prefix) =>
      cloud
        .list(prefix)
        .pipe(
          Effect.flatMap((keys) =>
            demand(keys.length === 0, `Not empty: ${prefix}`)
          )
        ),
    { discard: true }
  );

const approved = Config.String("REPLICA_PROBE_APPROVED").pipe(
  Config.withDefault("false"),
  Effect.mapError(() => stop("Set REPLICA_PROBE_APPROVED=true")),
  Effect.flatMap((value) =>
    demand(value === "true", "Set REPLICA_PROBE_APPROVED=true")
  )
);

const submit = Effect.fn("Drill.submit")(function* submit(
  cloud: Cloud,
  key: string,
  text: string
) {
  yield* quiet(cloud, [key]);

  return yield* cloud.put(key, text);
});

const Bundle = Schema.fromJsonString(Schema.Struct({ commit: Schema.String }));

export const closed = Effect.fn("Drill.closed")(function* closed(cloud: Cloud) {
  const commit = yield* Config.String("EXPECT_COMMIT").pipe(
    Effect.mapError(() => stop("Set EXPECT_COMMIT"))
  );

  yield* demand(/^[0-9a-f]{40}$/u.test(commit), "Set EXPECT_COMMIT");

  for (const path of ["/", "/xrpc/sh.mschf.ratking.mailbox.send"]) {
    const answer = yield* cloud.site(path);
    yield* demand(
      answer.status === 503 && answer.text === "STANDBY",
      "The standby is not closed"
    );
  }

  const version = yield* cloud.site("/.well-known/rat-king/version");

  const bundle = yield* Schema.decodeEffect(Bundle)(version.text).pipe(
    Effect.mapError(() => stop("Unreadable version"))
  );

  yield* demand(bundle.commit === commit, "Another commit is deployed");
  yield* demand(
    JSON.stringify(yield* cloud.schedules) === JSON.stringify(["* * * * *"]),
    "Expected one schedule, every minute"
  );

  const published = yield* cloud
    .get("contract")
    .pipe(
      Effect.mapError(() =>
        stop("No standby contract yet: wait for one scheduled pass")
      )
    );

  const verdict = pairing(published, yield* Clock.currentTimeMillis);
  yield* demand(
    verdict !== "stale",
    "The standby contract is stale: its schedule has stopped or its Worker is older"
  );
  yield* demand(
    verdict === "paired",
    "The standby contract differs from this checkout"
  );

  return ["STANDBY_CLOSED_PASS", "CONTRACT_PAIRED_PASS"];
});

const settled = Effect.fn("Drill.settled")(function* settled(
  cloud: Cloud,
  tag: { readonly minted: number; readonly nonce: string },
  cell: typeof Cell.Type
) {
  yield* quiet(cloud, [`inspect/${tag.nonce}`]);

  const answer = yield* cloud.get(`status/${tag.nonce}`).pipe(
    Effect.flatMap(Schema.decodeEffect(Answer)),
    Effect.mapError(() => stop("No readable inspection answer"))
  );

  if ("failed" in answer) {
    return yield* stop(`The inspection failed: ${answer.failed}`);
  }

  const now = yield* Clock.currentTimeMillis;
  yield* demand(
    answer.binding === cell.binding &&
      answer.name === cell.name &&
      answer.sampled >= tag.minted &&
      answer.sampled <= now + 10_000,
    "The answer is for another inspection"
  );
  yield* demand(
    answer.alarm === null && !answer.diverged,
    "Pending alarm or divergence: do not resume"
  );

  return { ...answer, age: now - answer.sampled };
});

export const start = Effect.fn("Drill.start")(function* start(
  cloud: Cloud,
  tag: string
) {
  yield* approved;
  const { minted, nonce } = yield* readTag(tag);
  const age = (yield* Clock.currentTimeMillis) - minted;
  yield* demand(age >= 0 && age < 900_000, "Plan a new tag");
  yield* closed(cloud);

  const cell = probeCell(nonce);
  yield* quiet(cloud, [
    ...backlog,
    `applied/${digestOf(cell)}`,
    `status/${nonce}`,
  ]);

  for (const { key, value } of probeCuts(nonce, minted)) {
    yield* submit(cloud, key, value);
  }

  yield* submit(
    cloud,
    `inspect/${nonce}`,
    JSON.stringify({ ...cell, challenge: true })
  );

  return [`PROBE_QUEUED ${tag}`];
});

export const check = Effect.fn("Drill.check")(function* check(
  cloud: Cloud,
  tag: string
) {
  const probe = yield* readTag(tag);
  yield* closed(cloud);
  yield* quiet(cloud, ["pending/", "challenge/"]);

  const cell = probeCell(probe.nonce);
  const applied = yield* cloud.get(`applied/${digestOf(cell)}`);
  yield* demand(applied === mark(2), "Wrong applied head");

  const answer = yield* settled(cloud, probe, cell);
  yield* demand(
    answer.watermark === mark(2) && answer.challenge === true,
    "The inspection ran before the cuts: inspect again"
  );

  const rejected = probeCuts(probe.nonce, probe.minted).at(-1);
  const poison = yield* cloud.list("poison/");
  const key = rejected?.key.replace("pending/", "poison/");
  yield* demand(
    key !== undefined && poison.length === 1 && poison[0] === key,
    "Expected only this probe's rejected cut in quarantine"
  );
  yield* demand(
    key !== undefined && (yield* cloud.get(key)) === rejected?.value,
    "The quarantined bytes changed"
  );

  return ["HEAD_FENCE_ALARM_PASS", "R2_CONDITIONS_PASS", "QUARANTINE_PASS"];
});

export const clean = Effect.fn("Drill.clean")(function* clean(
  cloud: Cloud,
  tag: string
) {
  yield* approved;
  const passed = yield* check(cloud, tag);

  for (const key of yield* cloud.list("poison/")) {
    yield* cloud.remove(key);
  }

  yield* quiet(cloud, ["poison/"]);

  return [...passed, "PROBE_QUARANTINE_REMOVED"];
});

const inspectable = (cell: typeof Cell.Type) =>
  demand(
    fauxCell(cell) || (cell.binding === "MAILBOX" && cell.name === trafficDid),
    "Faux cells only"
  );

export const inspect = Effect.fn("Drill.inspect")(function* inspect(
  cloud: Cloud,
  cell: typeof Cell.Type
) {
  yield* approved;
  yield* inspectable(cell);
  yield* closed(cloud);
  const tag = yield* mint;
  const { nonce } = yield* readTag(tag);
  yield* submit(cloud, `inspect/${nonce}`, JSON.stringify(cell));

  return [`INSPECTION_QUEUED ${tag}`];
});

const recent = Effect.fn("Drill.recent")(function* recent(
  cloud: Cloud,
  tag: string,
  cell: typeof Cell.Type
) {
  yield* closed(cloud);
  const answer = yield* settled(cloud, yield* readTag(tag), cell);
  yield* demand(answer.age < 600_000, "Stale answer: inspect again");
  const { watermark } = answer;

  if (watermark === null) {
    return yield* stop("The cell has never been restored");
  }

  return watermark;
});

const coldOnly = Effect.fn("Drill.coldOnly")(function* coldOnly(
  cloud: Cloud,
  cell: typeof Cell.Type
) {
  if (cell.binding !== "MAILBOX") {
    return false;
  }

  const receipt = `applied/${digestOf(cell)}`;
  const seed = `cold/${cell.name}`;

  return (
    !(yield* cloud.list(receipt)).includes(receipt) &&
    (yield* cloud.list(seed)).includes(seed)
  );
});

export const status = Effect.fn("Drill.status")(function* status(
  cloud: Cloud,
  tag: string,
  cell: typeof Cell.Type,
  step?: Step
) {
  yield* inspectable(cell);
  const relayed = cell.name.startsWith("did:web:cfpreview-relay-");
  yield* demand(!relayed || step !== undefined, "Name the step: seed or delta");
  const watermark = yield* recent(cloud, tag, cell);

  if (step !== undefined) {
    yield* demand(
      watermark === mark(step === "seed" ? 1 : 2),
      `The cell is not at the ${step}`
    );
    yield* quiet(cloud, backlog);
  }

  const head = yield* cloud.get(`heads/${digestOf(cell)}`);
  yield* demand(head === watermark, "The cell and heads/ differ");

  if (!(yield* coldOnly(cloud, cell))) {
    const applied = yield* cloud.get(`applied/${digestOf(cell)}`);
    yield* demand(applied === watermark, "The cell and applied/ differ");
  }

  return [`CELL_FRESH_PASS ${watermark}`];
});

export const probeStatus = Effect.fn("Drill.probeStatus")(function* probeStatus(
  cloud: Cloud,
  tag: string,
  original: string
) {
  const { nonce } = yield* readTag(original);
  const cell = probeCell(nonce);
  const watermark = yield* recent(cloud, tag, cell);
  const applied = yield* cloud.get(`applied/${digestOf(cell)}`);
  yield* demand(
    watermark === mark(2) && applied === mark(2),
    "The probe's head changed"
  );

  return [`PROBE_FENCE_ALARM_PASS ${watermark}`];
});
