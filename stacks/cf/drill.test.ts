import { Credentials } from "@alchemy.run/cloudflare/Credentials";
import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  Option,
  Path,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  beacon,
  lastPass,
  standbyFaults,
} from "../../apps/mailbox/src/replica.ts";
import { freshInputs, Inputs } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { connect } from "../../tools/cf-replica/drill/cloud.ts";
import { cron, price, proveCron } from "../../tools/cf-replica/drill/meters.ts";
import type { Evidence } from "../../tools/cf-replica/drill/meters.ts";
import {
  check,
  clean,
  closed,
  inspect,
  mark,
  mint,
  probeStatus,
  readTag,
  start,
  status,
} from "../../tools/cf-replica/drill/probe.ts";

const bin = process.env.REPLICA_TEST_BIN ?? "";

const commit = "c".repeat(40);

const Objects = Schema.Record(Schema.String, Schema.String);

const Answer = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const secret = Redacted.make("offline");

const apiBaseUrl = "https://example.test";

const scoped = Effect.succeed({
  apiBaseUrl,
  apiToken: secret,
  type: "apiToken" as const,
});

interface Site {
  crons: string[];
  graph: (query: string) => Schema.Json;
  objects: Record<string, string>;
  page: (path: string) => { body: string; status: number };
}

const quietSite = (): Site => ({
  crons: ["* * * * *"],
  graph: () => ({ data: null, errors: [{ message: "unset" }] }),
  objects: {},
  page: (path) =>
    path === "/.well-known/rat-king/version"
      ? { body: JSON.stringify({ commit }), status: 200 }
      : { body: "STANDBY", status: 503 },
});

const textOf = (body: { readonly _tag: string; readonly body?: unknown }) =>
  Schema.is(Schema.Uint8Array)(body.body)
    ? new TextDecoder().decode(body.body)
    : "";

const answered = (result: Schema.Json) => ({
  body: JSON.stringify({ result, success: true }),
  status: 200,
});

const rows = (found: Schema.Json) => ({
  data: { viewer: { accounts: [{ rows: found }] } },
});

const cloudFor = (site: Site) => {
  const object = (method: string, key: string, text: string) => {
    if (method === "PUT") {
      site.objects = { ...site.objects, [key]: text };

      return answered({ key });
    }

    const held = site.objects[key];

    if (method === "DELETE") {
      site.objects = Object.fromEntries(
        Object.entries(site.objects).filter(([name]) => name !== key)
      );

      return answered({ key });
    }

    return held === undefined
      ? { body: "", status: 404 }
      : { body: held, status: 200 };
  };

  const respond = (url: URL, method: string, text: string) => {
    if (url.hostname.endsWith(".workers.dev")) {
      return site.page(url.pathname);
    }

    const route = url.pathname.replace(/^.*\/accounts\/[0-9a-f]{32}\//u, "");
    const stored = "r2/buckets/rat-king-replica-snapshots/objects";

    if (route === "workers/subdomain") {
      return answered({ subdomain: "example" });
    }

    if (route.endsWith("/schedules")) {
      return answered({
        schedules: site.crons.map((entry) => ({ cron: entry })),
      });
    }

    if (route === stored) {
      const prefix = url.searchParams.get("prefix") ?? "";

      return answered(
        Object.keys(site.objects)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key }))
      );
    }

    return route.startsWith(`${stored}/`)
      ? object(method, decodeURIComponent(route.slice(stored.length + 1)), text)
      : { body: JSON.stringify(site.graph(text)), status: 200 };
  };

  return connect.pipe(
    Effect.provideService(Credentials, scoped),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.sync(() => {
          const { body, status: code } = respond(
            url,
            request.method,
            textOf(request.body)
          );

          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: code })
          );
        })
      )
    )
  );
};

const configuredWith = (approval: string) =>
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
        EXPECT_COMMIT: commit,
        REPLICA_PROBE_APPROVED: approval,
      })
    )
  );

const configured = configuredWith("true");

const refusal = <A, R>(
  effect: Effect.Effect<A, { readonly message: string }, R>
) =>
  Effect.match(effect, {
    onFailure: ({ message }) => message,
    onSuccess: () => "passed",
  });

it.effect(
  "the drill connects only with a scoped API token, never an account key or a login",
  () =>
    Effect.gen(function* credentialKinds() {
      const unreachable = HttpClient.make(() =>
        Effect.die("The drill sent a request")
      );

      const attempt = (credentials: Credentials["Service"]) =>
        refusal(connect).pipe(
          Effect.provideService(Credentials, credentials),
          Effect.provideService(HttpClient.HttpClient, unreachable)
        );

      expect(yield* attempt(scoped)).toBe("passed");

      const refused = "Inject a scoped Cloudflare API token";

      expect(
        yield* attempt(
          Effect.succeed({
            apiBaseUrl,
            apiKey: secret,
            email: "fixture",
            type: "apiKey",
          })
        )
      ).toBe(refused);
      expect(
        yield* attempt(
          Effect.succeed({
            accessToken: secret,
            apiBaseUrl,
            refreshToken: undefined,
            type: "oauth",
          })
        )
      ).toBe(refused);
    }).pipe(configured)
);

it.live(
  "the drill accepts what the real standby does with its probe and refuses it once any one fact is wrong, and the standby reports each pass and still inspects when a pass fails",
  () =>
    Effect.gen(function* drilled() {
      const site = quietSite();
      const cloud = yield* cloudFor(site);
      const inputs = yield* freshInputs(2);
      const origin = yield* serveLocal(inputs, "[]", "replica");

      const pass = Effect.fn("test.pass")(function* pass(broken: string) {
        const answer = yield* Effect.promise(
          fetch.bind(globalThis, `${origin}/drill`, {
            body: JSON.stringify({
              name: "",
              objects: site.objects,
              probe: broken,
            }),
            method: "POST",
          })
        );

        site.objects = yield* Schema.decodeUnknownEffect(Objects)(
          yield* Effect.promise(answer.json.bind(answer))
        );

        return standbyFaults(
          site.objects.contract ?? "",
          yield* Clock.currentTimeMillis
        ).faults;
      });

      const tag = yield* mint;
      const nonce = tag.slice(14);

      const cell = {
        binding: "AUTH_TOKENS",
        name: `did:web:cfpreview-probe-${nonce}.test.invalid`,
      } as const;

      const id = textDigest(`AUTH_TOKENS:${cell.name}`);

      expect(yield* refusal(start(cloud, tag))).toContain(
        "No standby contract yet"
      );
      expect(site.objects).toEqual({});
      expect(yield* pass("")).toEqual([]);
      expect(yield* closed(cloud)).toEqual([
        "STANDBY_CLOSED_PASS",
        "CONTRACT_PAIRED_PASS",
      ]);

      const { page } = site;

      for (const [reason, open] of [
        ["The standby is not closed", { body: "STANDBY", status: 200 }],
        ["The standby is not closed", { body: "ok", status: 503 }],
      ] as const) {
        site.page = () => open;
        expect(yield* refusal(closed(cloud))).toBe(reason);
      }

      site.page = (path) =>
        path === "/.well-known/rat-king/version"
          ? { body: JSON.stringify({ commit: "d".repeat(40) }), status: 200 }
          : page(path);
      expect(yield* refusal(closed(cloud))).toBe("Another commit is deployed");
      site.page = page;

      const quiet = site.objects;
      const minted = Number(tag.slice(0, 13));
      expect(yield* refusal(start(cloud, `${minted - 900_000}-${nonce}`))).toBe(
        "Plan a new tag"
      );
      expect(
        yield* refusal(start(cloud, tag).pipe(configuredWith("false")))
      ).toBe("Set REPLICA_PROBE_APPROVED=true");

      for (const prefix of ["pending/", "poison/", "inspect/", "challenge/"]) {
        site.objects = { ...quiet, [`${prefix}other`]: "" };
        expect(yield* refusal(start(cloud, tag))).toBe(`Not empty: ${prefix}`);
      }

      site.objects = quiet;
      yield* start(cloud, tag);
      expect(yield* refusal(start(cloud, tag))).toContain(
        "Not empty: pending/"
      );
      expect(yield* refusal(check(cloud, tag))).toContain(
        "Not empty: pending/"
      );
      expect(yield* pass("")).toEqual(["Cuts failed", "Cuts quarantined"]);
      expect(yield* check(cloud, tag)).toEqual([
        "HEAD_FENCE_ALARM_PASS",
        "R2_CONDITIONS_PASS",
        "QUARANTINE_PASS",
      ]);

      const settled = { ...site.objects };

      const rejected =
        Object.keys(settled).find((key) => key.startsWith("poison/")) ?? "";

      const answer = yield* Schema.decodeEffect(Answer)(
        settled[`status/${nonce}`] ?? "{}"
      );

      const amended = (change: Record<string, Schema.Json>) => ({
        [`status/${nonce}`]: JSON.stringify({
          ...answer,
          ...change,
        }),
      });

      for (const [reason, change] of [
        ["Expected only", { [`poison/${cell.name}/extra`]: "" }],
        ["Not empty: pending/", { "pending/other": "" }],
        ["Not empty: challenge/", { "challenge/other": "" }],
        ["Pending alarm or divergence", amended({ diverged: true })],
        ["Pending alarm or divergence", amended({ alarm: 1 })],
        ["The answer is for another", amended({ binding: "DESK" })],
        ["The answer is for another", amended({ name: "other" })],
        ["The answer is for another", amended({ sampled: minted - 1 })],
        [
          "The inspection failed: Wrong status cell",
          {
            [`status/${nonce}`]: JSON.stringify({
              failed: "Wrong status cell",
              sampled: 1,
            }),
          },
        ],
        ["The inspection ran before", amended({ watermark: mark(1) })],
        ["The inspection ran before", amended({ challenge: false })],
        ["The quarantined bytes changed", { [rejected]: "{}" }],
        ["The standby contract differs", { contract: "{}" }],
        [
          "The standby contract is stale",
          { contract: beacon(minted - 1_200_000) },
        ],
        ["Wrong applied head", { [`applied/${id}`]: mark(1) }],
      ] as const) {
        site.objects = { ...settled, ...change };
        expect(yield* refusal(check(cloud, tag))).toContain(reason);
      }

      site.objects = settled;
      expect(yield* clean(cloud, tag)).toContain("PROBE_QUARANTINE_REMOVED");
      expect(
        yield* refusal(
          inspect(cloud, { binding: "MAILBOX", name: "did:web:example.com" })
        )
      ).toBe("Faux cells only");

      const [queued = ""] = yield* inspect(cloud, cell);
      expect(yield* pass("")).toEqual([]);
      const last = lastPass(site.objects.contract ?? "");
      const [another = ""] = yield* inspect(cloud, cell);
      yield* pass("pending/");
      expect(last).toBeDefined();
      expect(lastPass(site.objects.contract ?? "")).toEqual(last);
      expect(site.objects).toHaveProperty([`status/${another.slice(-36)}`]);
      const later = queued.replace("INSPECTION_QUEUED ", "");
      expect(yield* probeStatus(cloud, later, tag)).toEqual([
        `PROBE_FENCE_ALARM_PASS ${mark(2)}`,
      ]);

      const standing = { ...site.objects, [`heads/${id}`]: mark(2) };
      const now = yield* Clock.currentTimeMillis;
      const aged = `${now - 700_000}-${later.slice(14)}`;

      const inspected = yield* Schema.decodeEffect(Answer)(
        standing[`status/${later.slice(14)}`] ?? "{}"
      );

      const reanswered = (change: Record<string, Schema.Json>) => ({
        [`status/${later.slice(14)}`]: JSON.stringify({
          ...inspected,
          ...change,
        }),
      });

      for (const [expected, change] of [
        ["passed", {}],
        ["Not empty: poison/", { "poison/other": "" }],
        ["Stale answer: inspect again", reanswered({ sampled: now - 600_001 })],
        ["The cell and applied/ differ", { [`applied/${id}`]: mark(1) }],
        ["The cell and heads/ differ", { [`heads/${id}`]: mark(1) }],
        ["The cell has never been restored", reanswered({ watermark: null })],
        ["The cell is not at the delta", reanswered({ watermark: mark(1) })],
      ] as const) {
        site.objects = { ...standing, ...change };
        expect(yield* refusal(status(cloud, aged, cell, "delta"))).toBe(
          expected
        );
      }

      for (const change of [
        { [`applied/${id}`]: mark(1) },
        reanswered({ watermark: mark(1) }),
      ]) {
        site.objects = { ...standing, ...change };
        expect(yield* refusal(probeStatus(cloud, later, tag))).toBe(
          "The probe's head changed"
        );
      }

      const cold = {
        binding: "MAILBOX",
        name: "did:web:cfpreview-cold.test.invalid",
      } as const;

      const reader = textDigest(`MAILBOX:${cold.name}`);
      const kept = `cold/${cold.name}`;

      const unseeded = {
        ...standing,
        ...reanswered(cold),
        [`heads/${reader}`]: mark(2),
      };

      const seeded = { ...unseeded, [kept]: "" };

      const unapplied = Object.fromEntries(
        Object.entries(standing).filter(([key]) => key !== `applied/${id}`)
      );

      for (const [expected, target, objects] of [
        ["passed", cold, seeded],
        [
          "The cell and applied/ differ",
          cold,
          { ...seeded, [`applied/${reader}`]: mark(1) },
        ],
        [
          "The cell and heads/ differ",
          cold,
          { ...seeded, [`heads/${reader}`]: mark(1) },
        ],
        ["Cloudflare HTTP 404", cold, unseeded],
        ["Cloudflare HTTP 404", cold, { ...unseeded, [`${kept}/other`]: "" }],
        [
          "Cloudflare HTTP 404",
          cell,
          { ...unapplied, [`cold/${cell.name}`]: "" },
        ],
      ] as const) {
        site.objects = objects;
        expect(yield* refusal(status(cloud, aged, target, "delta"))).toBe(
          expected
        );
      }

      site.objects = standing;
      expect(yield* refusal(status(cloud, later, cell, "seed"))).toBe(
        "The cell is not at the seed"
      );
      site.crons = [];
      expect(yield* refusal(closed(cloud))).toContain("Expected one schedule");
    }).pipe(
      Effect.scoped,
      configured,
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
      ])
    )
);

const at = (now: number, minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));

const evidenceFor = (
  now: number,
  dataset: "adaptive" | "scheduled",
  minutes: readonly number[],
  outcome = "success"
): Evidence => ({
  invocations:
    dataset === "scheduled"
      ? []
      : minutes.map((minute) => ({
          dimensions: {
            datetimeMinute: at(now, minute),
            source: "cron",
            status: outcome,
          },
          sum: { errors: 0, requests: 1 },
        })),
  now,
  operations: minutes.map((minute) => ({
    dimensions: { actionType: "ListObjects", datetimeMinute: at(now, minute) },
    sum: { requests: 2 },
  })),
  triggers:
    dataset === "adaptive"
      ? []
      : minutes.map((minute) => ({
          cron: "* * * * *",
          datetime: at(now, minute),
          status: outcome,
        })),
});

const Minute = Schema.Int.check(Schema.isBetween({ maximum: 15, minimum: 4 }));

const every = Array.from({ length: 12 }, (_, index) => index + 4);

it.effect.prop(
  "the schedule is proven only when each of the 12 settled minutes ran without a failure and listed R2",
  {
    dataset: Schema.Literals(["adaptive", "scheduled"]),
    minute: Minute,
    now: Schema.Int.check(
      Schema.isBetween({
        maximum: 1_900_000_000_000,
        minimum: 1_700_000_000_000,
      })
    ),
  },
  ({ minute, now, dataset }) =>
    Effect.gen(function* proven() {
      const whole = evidenceFor(now, dataset, every);
      const others = every.filter((each) => each !== minute);
      const gap = evidenceFor(now, dataset, others);

      const failed = evidenceFor(
        now,
        dataset,
        [minute],
        "scriptThrewException"
      );

      const missed = `No proven scheduled pass ${minute} minutes ago`;

      expect(yield* refusal(proveCron(whole))).toBe("passed");
      expect(yield* refusal(proveCron(gap))).toBe(missed);
      expect(
        yield* refusal(proveCron({ ...whole, operations: gap.operations }))
      ).toBe(missed);
      expect(
        yield* refusal(proveCron({ ...gap, operations: whole.operations }))
      ).toBe(missed);
      expect(
        yield* refusal(
          proveCron({
            ...whole,
            invocations: [...whole.invocations, ...failed.invocations],
            triggers: [...whole.triggers, ...failed.triggers],
          })
        )
      ).toContain("A scheduled pass failed");

      const [manual, faulted] = [
        { dimensions: { source: "fetch" }, sum: { errors: 0 } },
        { dimensions: { source: "cron" }, sum: { errors: 1 } },
      ].map(({ dimensions, sum }) => ({
        ...whole,
        invocations: evidenceFor(now, "adaptive", every).invocations.map(
          (row) => ({
            dimensions: { ...row.dimensions, ...dimensions },
            sum: { ...row.sum, ...sum },
          })
        ),
        triggers: [],
      }));

      expect(yield* refusal(proveCron(manual ?? whole))).toContain(
        "No proven scheduled pass 4, 5"
      );
      expect(yield* refusal(proveCron(faulted ?? whole))).toContain(
        "A scheduled pass failed"
      );
    }),
  { arbitrary: { runs: 40 } }
);

it.live.prop(
  "the schedule is read from whichever dataset the account has",
  { source: Schema.Literals(["eventType", "requestSource", "scheduled"]) },
  ({ source }) =>
    Effect.gen(function* datasets() {
      const now = yield* Clock.currentTimeMillis;
      const dataset = source === "scheduled" ? "scheduled" : "adaptive";
      const evidence = evidenceFor(now, dataset, every);
      const site = quietSite();

      site.graph = (query) => {
        if (query.includes("r2Operations")) {
          return rows(evidence.operations);
        }

        if (query.includes("workersInvocationsScheduled")) {
          return rows(evidence.triggers);
        }

        return query.includes(`source:${source}`)
          ? rows(evidence.invocations)
          : { data: null, errors: [{ message: "unknown field" }] };
      };

      const cloud = yield* cloudFor(site);
      expect(yield* cron(cloud)).toEqual([
        "CRON_PASS 12 of 12 settled minutes ran and listed R2",
      ]);
    }).pipe(configured),
  { arbitrary: { runs: 12 } }
);

const published = {
  CopyObject: 4.5,
  DeleteObject: 0,
  GetObject: 0.36,
  HeadObject: 0.36,
  ListObjects: 4.5,
  ListObjectsV2: 4.5,
  PutObject: 4.5,
};

const usageFor = (requests: Record<string, number>, rowsWritten: number) => ({
  objects: Object.entries(requests).map(([actionType, count]) => ({
    dimensions: { actionType },
    sum: { requests: count },
  })),
  rpc: [{ sum: { errors: 0, requests: 9 } }],
  sql: [{ sum: { duration: 1, rowsRead: 1, rowsWritten } }],
  worker: [{ sum: { cpuTimeUs: 1000, errors: 0, requests: 1 } }],
});

const Kind = Schema.Literals([
  "CopyObject",
  "DeleteObject",
  "GetObject",
  "HeadObject",
  "ListObjects",
  "ListObjectsV2",
  "PutObject",
]);

it.effect.prop(
  "each metered operation adds its published price, and a missing or unknown meter gives no price",
  {
    count: Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 })),
    cuts: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })),
    kind: Kind,
  },
  ({ count, cuts, kind }) =>
    Effect.gen(function* priced() {
      const base = { GetObject: 1, PutObject: 1 };
      const before = yield* price(usageFor(base, 1), cuts);

      const after = yield* price(
        usageFor({ ...base, [kind.toLowerCase()]: count }, 1 + count),
        cuts
      );

      expect(after.micro - before.micro).toBeCloseTo(
        count * (published[kind] + 1),
        6
      );
      expect(after.perCut * cuts).toBeCloseTo(after.micro, 6);

      const usage = usageFor(base, 1);
      const metered = { duration: 0, rowsRead: 0, rowsWritten: 0 };

      for (const [rate, more] of [
        [0.15, { rpc: [{ sum: { errors: 0, requests: count } }] }],
        [12.5, { sql: [{ sum: { ...metered, duration: count } }] }],
        [0.001, { sql: [{ sum: { ...metered, rowsRead: count } }] }],
        [
          0.02,
          {
            worker: [
              { sum: { cpuTimeUs: count * 1000, errors: 0, requests: 0 } },
            ],
          },
        ],
        [
          0.3,
          { worker: [{ sum: { cpuTimeUs: 0, errors: 0, requests: count } }] },
        ],
      ] as const) {
        const extra = { rpc: [], sql: [], worker: [], ...more };

        const { micro } = yield* price(
          {
            ...usage,
            rpc: [...usage.rpc, ...extra.rpc],
            sql: [...usage.sql, ...extra.sql],
            worker: [...usage.worker, ...extra.worker],
          },
          cuts
        );

        expect(micro - before.micro).toBeCloseTo(count * rate, 6);
      }

      expect(
        yield* refusal(price(usageFor({ ...base, SelectObject: 1 }, 1), cuts))
      ).toBe("Unpriced R2 operation");

      for (const lacking of [
        usageFor({ PutObject: 1 }, 1),
        usageFor({ GetObject: 1 }, 1),
        usageFor(base, 0),
        { ...usageFor(base, 1), rpc: [] },
        { ...usageFor(base, 1), worker: [] },
      ]) {
        expect(yield* refusal(price(lacking, cuts))).toContain(
          "Missing meters"
        );
      }
    }),
  { arbitrary: { runs: 60 } }
);

it.live.skipIf(bin === "")(
  "the relay, raw pipe and verification scripts pass offline and stop where they should",
  () =>
    Effect.gen(function* rehearsed() {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const kit = path.resolve(
        import.meta.dirname,
        "../../tools/cf-replica/drill"
      );

      const output = yield* spawner.string(
        ChildProcess.make("python3", ["-I", path.join(kit, "rehearse.py")], {
          extendEnv: true,
        })
      );

      expect(output.trimEnd().split("\n").at(-1)).toBe("REHEARSAL_PASS");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "the installed drill command mints tags and fixtures with no environment, and every command that would reach Cloudflare refuses without an account",
  () =>
    Effect.gen(function* installed() {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const file = path.resolve(
        import.meta.dirname,
        "../../tools/cf-replica/drill/cli.ts"
      );

      const drill = (...args: string[]) =>
        Effect.gen(function* invoke() {
          const child = yield* spawner.spawn(
            ChildProcess.make(process.execPath, [file, ...args], {
              env: {
                HOME: process.env.HOME ?? "",
                PATH: process.env.PATH ?? "",
              },
            })
          );

          const text = yield* child.all.pipe(
            Stream.decodeText(),
            Stream.mkString
          );

          return { code: yield* child.exitCode, text };
        }).pipe(Effect.scoped);

      const planned = yield* drill("plan");
      const tag = planned.text.trim().replace("PROBE_TAG ", "");
      expect(planned.code).toBe(0);
      expect(yield* refusal(readTag(tag))).toBe("passed");

      const minted = yield* drill("fixture");
      expect(minted.code).toBe(0);
      expect(
        Option.isSome(
          Schema.decodeOption(Schema.fromJsonString(Inputs))(minted.text)
        )
      ).toBe(true);

      const target = ["AUTH_TOKENS", "did:web:cfpreview-x.test.invalid"];

      for (const args of [
        ["credential"],
        ["closed"],
        ["cron"],
        ["start", tag],
        ["check", tag],
        ["clean", tag],
        ["inspect", ...target],
        ["status", tag, ...target, "seed"],
        ["probe-status", tag, tag],
        ["cost", "1", "1", tag],
      ]) {
        const { code, text } = yield* drill(...args);
        expect(code, args[0]).toBe(1);
        expect(text, args[0]).toContain("Inject CLOUDFLARE_ACCOUNT_ID");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);
