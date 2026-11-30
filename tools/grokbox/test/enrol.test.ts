// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off newPromise:off schemaSyncInEffect:off -- Drives the enrol handler, the rendered bootstrap script and box helpers against local fixtures.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text as readText } from "node:stream/consumers";

import { it } from "@effect/vitest";
import {
  Arbitrary,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, expect } from "vitest";

import { peerOfWhois } from "../enrol/adapters.ts";
import { bootstrapScript, oneCommand } from "../enrol/bootstrap-script.ts";
import {
  countUnread,
  detectRoute,
  launchEnv,
  reaches,
  send,
  staleProcesses,
  wrapperScript,
} from "../enrol/box.ts";
import type { Route } from "../enrol/box.ts";
import { PROBE_HEADER } from "../enrol/contract.ts";
import { admit, Limit, limitLayer, Whois } from "../enrol/gate.ts";
import type { PeerValue } from "../enrol/gate.ts";
import {
  enrol,
  fingerprintOf,
  fingerprintOfDocument,
  generationName,
  generationOf,
  Ledger,
  NameTaken,
  Registrar,
} from "../enrol/rotation.ts";
import type { GenerationValue } from "../enrol/rotation.ts";
import { EnrolSettings, handle } from "../enrol/server.ts";

const directories: string[] = [];

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }

  for (const dir of directories.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

const directory = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "grokbox-enrol-"));

  directories.push(dir);

  return dir;
};

const gate = { node: "testbox", tag: "tag:test-bot" };

const alias = "grokbot/rebuild-test";

const didTemplate = "did:web:{agent}.example.invalid";

const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

const manifestFor = (kit: Uint8Array) => ({
  commit: "0".repeat(40),
  dirty: false,
  kit: sha(kit),
  node: {
    sha256: "1".repeat(64),
    tarball: "node.tar.gz",
    version: process.versions.node,
  },
});

const keyFor = (index: number) => {
  const coordinate = (tag: string) =>
    `${tag}${String(index)}`.padEnd(43, "Q").slice(0, 43);

  return {
    agreement: {
      crv: "P-256" as const,
      kty: "EC" as const,
      x: coordinate("ax"),
      y: coordinate("ay"),
    },
    signing: {
      crv: "P-256" as const,
      kty: "EC" as const,
      x: coordinate("sx"),
      y: coordinate("sy"),
    },
  };
};

const PeerArbitrary = Arbitrary.schema(
  Schema.Struct({
    node: Schema.Literals(["testbox", "otherbox", "buildhost", "testbox-1"]),
    tags: Schema.Array(
      Schema.Literals(["tag:test-bot", "tag:other-bot", "tag:server"])
    ),
  })
);

it.prop(
  "the gate admits only a known node with the exact name carrying the tag",
  [PeerArbitrary, Arbitrary.schema(Schema.Boolean)],
  ([peer, known]) => {
    const refusal = admit(gate, known ? Option.some(peer) : Option.none());

    expect(Option.isNone(refusal)).toBe(
      known &&
        peer.node === gate.node &&
        peer.tags.some((tag) => tag === gate.tag)
    );
  }
);

const whoisCapture = (node: Readonly<Record<string, Schema.Json>>) =>
  JSON.stringify({
    CapMap: null,
    Node: {
      Addresses: ["192.0.2.41/32"],
      Cap: 138,
      Created: "2026-01-01T00:00:00Z",
      Hostinfo: { Hostname: "testbox", OS: "linux" },
      ID: 1234,
      LastSeen: "2026-01-02T00:00:00Z",
      Online: false,
      StableID: "nExampleStable1",
      User: 5678,
      ...node,
    },
    UserProfile: {
      DisplayName: "Tagged Devices",
      ID: 5678,
      LoginName: "tagged-devices",
    },
  });

it.prop(
  "whois decoding takes the node from ComputedName or the first label of Name, needs no MachineAuthorized, and keeps StableID",
  [
    Arbitrary.schema(Schema.Literals(["computed", "name", "both", "neither"])),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([naming, tagged]) => {
    const names = {
      both: { ComputedName: "testbox", Name: "otherbox.example.invalid." },
      computed: { ComputedName: "testbox" },
      name: { Name: "testbox.example.invalid." },
      neither: {},
    };

    const node = tagged
      ? { ...names[naming], Tags: ["tag:test-bot"] }
      : names[naming];

    const peer = peerOfWhois(whoisCapture(node));

    if (naming === "neither") {
      expect(Option.isNone(peer)).toBe(true);

      return;
    }

    expect(Option.getOrUndefined(peer)).toEqual({
      node: "testbox",
      stableId: "nExampleStable1",
      tags: tagged ? ["tag:test-bot"] : [],
    });
    expect(Option.isNone(admit(gate, peer))).toBe(tagged);
  }
);

interface IssuerFake {
  readonly bound: Map<string, string>;
  readonly successor: Map<string, string>;
  calls: number;
}

const harness = Effect.fn("Test.harness")(function* harness(
  peers: ReadonlyMap<string, PeerValue>
) {
  const issuer: IssuerFake = {
    bound: new Map(),
    calls: 0,
    successor: new Map(),
  };

  const ledger = yield* Ref.make<readonly GenerationValue[]>([]);

  const kit = new TextEncoder().encode("kit");

  const layer = Layer.mergeAll(
    Layer.succeed(
      EnrolSettings,
      EnrolSettings.of({
        bootstrap: "#!/bin/sh\n",
        boxConfig: {
          didTemplate,
          endpoint: "http://mailbox.example.invalid",
          serviceDid: "did:web:svc.example.invalid",
        },
        enrolLock: Semaphore.makeUnsafe(1),
        gate,
        kit,
        manifest: manifestFor(kit),
        node: Option.none(),
        rotation: { alias, didTemplate },
      })
    ),
    Layer.succeed(Limit, Limit.of({ take: () => Effect.succeed(true) })),
    Layer.succeed(
      Whois,
      Whois.of({
        lookup: (address) =>
          Effect.succeed(Option.fromNullishOr(peers.get(address))),
      })
    ),
    Layer.succeed(
      Ledger,
      Ledger.of({
        read: Ref.get(ledger),
        write: (next) => Ref.set(ledger, next),
      })
    ),
    Layer.succeed(
      Registrar,
      Registrar.of({
        register: (name, document) =>
          Effect.suspend(() => {
            issuer.calls += 1;

            const key = fingerprintOfDocument(document);

            const existing = issuer.bound.get(name);

            if (existing !== undefined && existing !== key) {
              return Effect.fail(new NameTaken({ row: name }));
            }

            issuer.bound.set(name, key);

            return Effect.succeed(document.id);
          }),
        retire: (name, successor) =>
          Effect.sync(() => {
            issuer.calls += 1;

            issuer.successor.set(name, successor);
          }),
        rows: (prefix) =>
          Effect.sync(() => {
            issuer.calls += 1;

            return [...issuer.bound].flatMap(([name, fingerprint]) =>
              generationOf(prefix, name) === undefined
                ? []
                : [{ fingerprint, name }]
            );
          }),
      })
    )
  );

  const call = (address: string, method: string, url: string, body?: string) =>
    handle(
      HttpServerRequest.fromWeb(
        new Request(
          `http://enrol.example.invalid${url}`,
          body === undefined ? { method } : { body, method }
        )
      ).modify({ peerAddress: Option.some(address) })
    ).pipe(
      Effect.map(HttpServerResponse.toWeb),
      Effect.flatMap((response) =>
        Effect.promise(async () => ({
          body: await response.text(),
          status: response.status,
        }))
      ),
      Effect.provide(layer)
    );

  return { call, issuer, ledger };
});

const allowed = "192.0.2.1";

const peers = new Map<string, PeerValue>([
  [allowed, { node: "testbox", stableId: "nStable1", tags: ["tag:test-bot"] }],
  ["192.0.2.2", { node: "otherbox", tags: ["tag:test-bot"] }],
  ["192.0.2.3", { node: "testbox", tags: ["tag:server"] }],
]);

it.effect.prop(
  "every route refuses callers the gate refuses, and never reaches the issuer",
  [
    Arbitrary.schema(Schema.Literals(["192.0.2.2", "192.0.2.3", "192.0.2.9"])),
    Arbitrary.schema(Schema.Literals(["/bootstrap", "/enrol", "/kit/x.tgz"])),
  ],
  ([address, route]) =>
    Effect.gen(function* refused() {
      const { call, issuer } = yield* harness(peers);

      const answer = yield* call(
        address,
        route === "/enrol" ? "POST" : "GET",
        route,
        route === "/enrol" ? JSON.stringify(keyFor(1)) : undefined
      );

      expect(answer.status).toBe(route === "/bootstrap" ? 200 : 403);
      expect(answer.body).toContain("Forbidden");
      expect(issuer.calls).toBe(0);

      if (route === "/bootstrap") {
        const shell = spawnSync("sh", [], {
          encoding: "utf-8",
          input: answer.body,
        });

        expect(shell.stdout).toMatch(/^failed: enrol: Forbidden: /u);
        expect(shell.status).toBe(1);
      }
    })
);

it.effect.prop(
  "enrolment refuses private key material and malformed keys before the issuer",
  [Arbitrary.schema(Schema.Literals(["private", "short", "junk"]))],
  ([kind]) =>
    Effect.gen(function* malformed() {
      const { call, issuer } = yield* harness(peers);

      const key = keyFor(1);

      const bodies = {
        junk: "{",
        private: JSON.stringify({
          ...key,
          signing: { ...key.signing, d: "secret" },
        }),
        short: JSON.stringify({
          ...key,
          agreement: { ...key.agreement, x: "abc" },
        }),
      };

      const body = bodies[kind];

      const answer = yield* call(allowed, "POST", "/enrol", body);

      expect(answer.status).toBe(400);
      expect(issuer.calls).toBe(0);
    })
);

const Answer = Schema.fromJsonString(
  Schema.Struct({
    forwarding: Schema.String,
    generation: Schema.Int,
    name: Schema.String,
    rotated: Schema.Boolean,
  })
);

const ModelStep = Schema.Struct({
  key: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 })),
  loseLedger: Schema.Boolean,
});

it.effect.prop(
  "enrolment model: repeats are no-ops, new keys rotate, old keys are refused, a lost ledger rebuilds from the issuer, and every old row forwards to the newest",
  [Arbitrary.schema(Schema.Array(ModelStep).check(Schema.isMaxLength(12)))],
  ([steps]) =>
    Effect.gen(function* model() {
      const { call, issuer, ledger } = yield* harness(peers);

      const history: string[] = [];

      let synced = true;

      for (const step of steps) {
        if (step.loseLedger) {
          yield* Ref.set(ledger, []);

          synced = false;
        }

        const fingerprint = fingerprintOf(keyFor(step.key));

        const before = issuer.calls;

        const answer = yield* call(
          allowed,
          "POST",
          "/enrol",
          JSON.stringify(keyFor(step.key))
        );

        const position = history.indexOf(fingerprint);

        if (position !== -1 && position < history.length - 1) {
          expect(answer.status).toBe(409);
          expect(answer.body).toContain("KeyRetired");

          if (synced) {
            expect(issuer.calls).toBe(before);
          }

          continue;
        }

        expect(answer.status).toBe(200);

        const body = Schema.decodeUnknownSync(Answer)(answer.body);

        if (position === history.length - 1 && position !== -1) {
          expect(body.rotated).toBe(false);

          if (synced) {
            expect(issuer.calls).toBe(before);
          }
        } else {
          history.push(fingerprint);

          expect(body.rotated).toBe(true);
        }

        synced = true;

        expect(body.generation).toBe(history.length);
        expect(body.name).toBe(generationName(alias, history.length));
        expect(body.forwarding).toBe("ok");

        for (let generation = 1; generation < history.length; generation += 1) {
          expect(issuer.successor.get(generationName(alias, generation))).toBe(
            body.name
          );
        }

        expect(issuer.successor.has(body.name)).toBe(false);
        expect(issuer.bound.size).toBe(history.length);
      }
    }),
  { arbitrary: { runs: 60 } }
);

it.effect.prop(
  "a changed tailnet StableID is flagged node-changed once, and never blocks the enrol",
  [
    Arbitrary.schema(
      Schema.Array(Schema.Literals(["nStable1", "nStable2", "unknown"])).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(6)
      )
    ),
  ],
  ([ids]) =>
    Effect.gen(function* nodeChanged() {
      const { ledger } = yield* harness(peers);

      const services = Layer.mergeAll(
        Layer.succeed(
          Ledger,
          Ledger.of({
            read: Ref.get(ledger),
            write: (next) => Ref.set(ledger, next),
          })
        ),
        Layer.succeed(
          Registrar,
          Registrar.of({
            register: (_, document) => Effect.succeed(document.id),
            retire: () => Effect.void,
            rows: () => Effect.succeed([]),
          })
        )
      );

      let seen: string | undefined;

      for (const id of ids) {
        const stableId = id === "unknown" ? undefined : id;

        const outcome = yield* enrol(
          { alias, didTemplate },
          keyFor(1),
          stableId
        ).pipe(Effect.provide(services));

        expect(outcome.name).toBe(generationName(alias, 1));
        expect(outcome.nodeChanged).toBe(
          stableId !== undefined && seen !== undefined && seen !== stableId
        );

        seen = stableId ?? seen;
      }
    })
);

it.prop(
  "the service URL must be plain http; https and odd characters are refused before any script is rendered",
  [
    Arbitrary.schema(
      Schema.Literals([
        "http://enrol.example.invalid:18799",
        "https://enrol.example.invalid:18799",
        "http://enrol.example.invalid:18799/$(id)",
        "ftp://enrol.example.invalid",
      ])
    ),
  ],
  ([server]) => {
    const render = () => bootstrapScript(server, manifestFor(new Uint8Array()));

    if (server === "http://enrol.example.invalid:18799") {
      expect(render()).toContain(`server='${server}'`);
      expect(oneCommand(server)).toContain(`${server}/bootstrap`);
    } else {
      expect(render).toThrow("unsafe server URL");
      expect(() => oneCommand(server)).toThrow("unsafe server URL");
    }
  }
);

const Address = Schema.Struct({ port: Schema.Int });

const listen = async (server: Server) => {
  servers.push(server);

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  return `http://127.0.0.1:${Schema.decodeUnknownSync(Address)(server.address()).port}`;
};

const serve = async (routes: Readonly<Record<string, Uint8Array | string>>) =>
  await listen(
    createServer((request, response) => {
      const body = routes[request.url ?? ""];

      if (body === undefined) {
        response.writeHead(404).end();
      } else {
        response.writeHead(200).end(body);
      }
    })
  );

const tarOf = (dir: string, files: Readonly<Record<string, string>>) => {
  const tree = path.join(dir, "tree");

  spawnSync("mkdir", ["-p", tree]);

  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(tree, name), text);
  }

  const archive = path.join(dir, "kit.tgz");

  expect(
    spawnSync("tar", ["-czf", archive, "-C", tree, ...Object.keys(files)])
      .status
  ).toBe(0);

  return archive;
};

it.effect.prop(
  "the bootstrap runs only a kit whose bytes match the pinned sha256",
  [Arbitrary.schema(Schema.Boolean)],
  ([tampered]) =>
    Effect.promise(async () => {
      const dir = directory();

      const archive = tarOf(dir, {
        "box.mjs": [
          "process.stdout.write(",
          '"ran " + process.argv.slice(2).join(" ") + "\\n"',
          ");\n",
        ].join(""),
      });

      const pinned = new Uint8Array(readFileSync(archive));

      const served = tampered ? new Uint8Array([...pinned, 0]) : pinned;

      const manifest = manifestFor(pinned);

      const server = await serve({ [`/kit/${manifest.kit}.tgz`]: served });

      const script = bootstrapScript(server, manifest);

      const home = path.join(dir, "home");

      const child = spawn("sh", [], {
        env: {
          HOME: home,
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        },
      });

      child.stdin.end(script);

      const stdout = await readText(child.stdout);

      await once(child, "close");

      const result = { status: child.exitCode, stdout };

      if (tampered) {
        expect(result.stdout.trim()).toBe(
          "failed: kit: sha256 mismatch; refusing a tampered download"
        );
        expect(result.status).toBe(1);
      } else {
        expect(result.stdout.trim()).toMatch(/^ran rebuild --server /u);
        expect(result.status).toBe(0);
      }
    })
);

const RouteArbitrary = Arbitrary.schema(
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("direct") }),
    Schema.Struct({
      mode: Schema.Literal("proxy"),
      proxy: Schema.Literals([
        "http://127.0.0.1:1055",
        "http://127.0.0.1:3128",
      ]),
    }),
  ])
);

it.prop(
  "the launch wrapper carries proxy settings only on a proxy route",
  [RouteArbitrary],
  ([route]) => {
    const script = wrapperScript({
      env: { ...launchEnv(route), RATKING_CONFIG: "/box/pi.json" },
      exec: [
        "/box/node",
        "/box/ratking-mcp.mjs",
        "--as",
        "grokbot/rebuild-test-g1",
      ],
    });

    const proxied = route.mode === "proxy";

    expect(script.includes("export NODE_USE_ENV_PROXY='1'")).toBe(proxied);
    expect(script.includes("export HTTP_PROXY=")).toBe(proxied);
    expect(script.includes("export HTTPS_PROXY=")).toBe(proxied);
    expect(script).toContain("export RATKING_CONFIG='/box/pi.json'");
  }
);

it.effect.prop(
  "route detection prefers direct, then the first proxy that reaches the service",
  [
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Array(Schema.Boolean).check(Schema.isMaxLength(4))),
  ],
  ([direct, proxies]) =>
    Effect.promise(async () => {
      const candidates = proxies.map(
        (_, index) => `http://127.0.0.1:${3000 + index}`
      );

      const found = await detectRoute(
        "http://enrol.example.invalid",
        candidates,
        async (_, route: Route) =>
          await Promise.resolve(
            route.mode === "direct"
              ? direct
              : proxies[candidates.indexOf(route.proxy)] === true
          )
      );

      const first = proxies.indexOf(true);

      let expected: Route | undefined;

      if (direct) {
        expected = { mode: "direct" };
      } else if (first !== -1) {
        expected = { mode: "proxy", proxy: candidates[first] ?? "" };
      }

      expect(found).toEqual(expected);
    })
);

it.effect.prop(
  "a route counts only when /probe answers 204 with the enrol service marker",
  [
    Arbitrary.schema(Schema.Literals([200, 204, 404, 502])),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([status, marked]) =>
    Effect.promise(async () => {
      const server = await listen(
        createServer((_, response) => {
          response
            .writeHead(status, marked ? { [PROBE_HEADER]: "1" } : {})
            .end();
        })
      );

      expect(await reaches(`${server}/probe`, { mode: "direct" })).toBe(
        status === 204 && marked
      );
    })
);

const freePort = async () => {
  const url = await listen(createServer());

  const server = servers.pop();

  server?.close();

  if (server !== undefined) {
    await once(server, "close");
  }

  return url;
};

it.effect.prop(
  "the one command always prints one line: the script's own line through either route, else a fetch failure",
  [
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Literals(["working", "refused"])),
  ],
  ([directUp, proxyUp, outcome]) =>
    Effect.promise(async () => {
      const script =
        outcome === "working"
          ? "#!/bin/sh\necho 'working: test'\n"
          : "#!/bin/sh\nprintf '%s\\n' 'failed: enrol: Forbidden: no'\nexit 1\n";

      const handler = createServer((request, response) => {
        if ((request.url ?? "").endsWith("/bootstrap")) {
          response.writeHead(200).end(script);
        } else {
          response.writeHead(404).end();
        }
      });

      const server = directUp ? await listen(handler) : await freePort();

      const proxy = proxyUp
        ? await listen(
            createServer((request, response) => {
              response
                .writeHead(request.url === `${server}/bootstrap` ? 200 : 404)
                .end(request.url === `${server}/bootstrap` ? script : "");
            })
          )
        : await freePort();

      const child = spawn("sh", ["-c", oneCommand(server, proxy)], {
        env: { HOME: directory(), PATH: "/usr/bin:/bin" },
      });

      const stdout = await readText(child.stdout);

      await once(child, "close");

      const lines = stdout.trim().split("\n");

      expect(lines).toHaveLength(1);

      if (!directUp && !proxyUp) {
        expect(lines[0]).toBe(
          `failed: fetch: bootstrap unreachable direct or through ${proxy}`
        );
        expect(child.exitCode).toBe(1);
      } else if (outcome === "working") {
        expect(lines[0]).toBe("working: test");
        expect(child.exitCode).toBe(0);
      } else {
        expect(lines[0]).toBe("failed: enrol: Forbidden: no");
        expect(child.exitCode).toBe(1);
      }
    }),
  { arbitrary: { runs: 24 } }
);

it.effect("a proxy route sends the absolute URL to the proxy", () =>
  Effect.promise(async () => {
    const seen: string[] = [];

    const proxy = await listen(
      createServer((request, response) => {
        seen.push(request.url ?? "");

        response.writeHead(200).end("ok");
      })
    );

    const answer = await send(
      "http://enrol.example.invalid:18799/probe",
      { mode: "proxy", proxy },
      "GET"
    );

    expect(answer.status).toBe(200);
    expect(seen).toEqual(["http://enrol.example.invalid:18799/probe"]);
  })
);

const killable = ["/old/tools/grokbox/poll.sh", "/old/kit/ratking.mjs"];

const protectedLines = [
  "/old/apps/ratking-mcp/bin/ratking-mcp.ts",
  "/old/kit/ratking-mcp.mjs",
  "/old/tools/grokbox/ensure.sh",
  "tailscaled",
  "tailscale",
];

const Entry = Schema.Struct({
  argv: Schema.Array(
    Schema.Literals([
      "node",
      "sh",
      ...killable,
      ...protectedLines,
      "/kit/current/ratking.mjs",
      "--as",
      "grokbot/example",
      "inbox",
    ])
  ).check(Schema.isMinLength(1)),
  pid: Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 2 })),
  uid: Schema.Literals([1000, 1001]),
});

it.prop(
  "self-heal stops only this uid's old pollers; never a ratking-mcp connector, a tailscale supervisor, the current kit or spared pids",
  [Arbitrary.schema(Schema.Array(Entry).check(Schema.isMaxLength(12)))],
  ([entries]) => {
    const spare = new Set([2, 3]);

    const chosen = staleProcesses(entries, {
      keep: "/kit/current",
      spare,
      uid: 1000,
    });

    for (const entry of entries) {
      const expected =
        entry.uid === 1000 &&
        !spare.has(entry.pid) &&
        entry.argv.some((part) => killable.includes(part)) &&
        !entry.argv.some((part) => protectedLines.includes(part)) &&
        !entry.argv.includes("/kit/current/ratking.mjs");

      expect(chosen.includes(entry)).toBe(expected);
    }
  }
);

const Page = Schema.Struct({
  messages: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 })),
  unreadable: Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: 0 })),
});

it.prop(
  "the unread count sums messages and unreadable entries across every inbox page",
  [
    Arbitrary.schema(
      Schema.Array(Page).check(Schema.isMinLength(1), Schema.isMaxLength(6))
    ),
  ],
  ([pages]) => {
    const asked: number[] = [];

    const count = countUnread((after) => {
      asked.push(after);

      const index = after / 10;

      const page = pages[index] ?? { messages: 0, unreadable: 0 };

      return {
        hasMore: index < pages.length - 1,
        messages: Array.from({ length: page.messages }),
        throughSeq: (index + 1) * 10,
        unreadable: Array.from({ length: page.unreadable }),
      };
    });

    expect(count).toBe(
      pages.reduce((sum, page) => sum + page.messages + page.unreadable, 0)
    );
    expect(asked).toEqual(pages.map((_, index) => index * 10));
  }
);

it.effect.prop(
  "the rate limiter allows exactly the window's limit, then refuses until the window slides",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))
    ),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 }))
    ),
  ],
  ([limit, calls]) =>
    Effect.gen(function* limited() {
      const results = yield* Effect.forEach(Array.from({ length: calls }), () =>
        Limit.use((gateway) => gateway.take("enrol"))
      );

      expect(results).toEqual(
        Array.from({ length: calls }, (_, index) => index < limit)
      );

      expect(yield* Limit.use((gateway) => gateway.take("unknown"))).toBe(
        false
      );

      yield* TestClock.adjust(60_001);

      expect(yield* Limit.use((gateway) => gateway.take("enrol"))).toBe(true);
    }).pipe(Effect.provide(limitLayer({ enrol: { limit, periodMs: 60_000 } })))
);
