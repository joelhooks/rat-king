// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off newPromise:off schemaSyncInEffect:off -- Drives the enrol handler, the rendered bootstrap script and box helpers against local fixtures.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { afterEach, expect } from "vitest";

import { bootstrapScript } from "../enrol/bootstrap-script.ts";
import {
  detectRoute,
  launchEnv,
  send,
  staleProcesses,
  wrapperScript,
} from "../enrol/box.ts";
import type { Route } from "../enrol/box.ts";
import { admit, Limit, Whois } from "../enrol/gate.ts";
import type { PeerValue } from "../enrol/gate.ts";
import {
  fingerprintOf,
  generationName,
  Ledger,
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
    expect(spawnSync("gio", ["trash", dir]).status).toBe(0);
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
    authorized: Schema.Boolean,
    node: Schema.Literals(["testbox", "otherbox", "buildhost", "testbox-1"]),
    tags: Schema.Array(
      Schema.Literals(["tag:test-bot", "tag:other-bot", "tag:server"])
    ),
  })
);

it.prop(
  "the gate admits only the named node carrying the tag, authorized; nothing else",
  [PeerArbitrary, Arbitrary.schema(Schema.Boolean)],
  ([peer, known]) => {
    const refusal = admit(gate, known ? Option.some(peer) : Option.none());

    expect(Option.isNone(refusal)).toBe(
      known &&
        peer.node === gate.node &&
        peer.tags.some((tag) => tag === gate.tag) &&
        peer.authorized
    );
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
          Effect.sync(() => {
            issuer.calls += 1;

            const key = document.verificationMethod
              .map((method) => method.publicKeyJwk.x)
              .join(".");

            const existing = issuer.bound.get(name);

            if (existing !== undefined && existing !== key) {
              throw new Error(`NameTaken ${name}`);
            }

            issuer.bound.set(name, key);

            return document.id;
          }),
        retire: (name, successor) =>
          Effect.sync(() => {
            issuer.calls += 1;

            issuer.successor.set(name, successor);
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
  [allowed, { authorized: true, node: "testbox", tags: ["tag:test-bot"] }],
  ["192.0.2.2", { authorized: true, node: "otherbox", tags: ["tag:test-bot"] }],
  ["192.0.2.3", { authorized: true, node: "testbox", tags: ["tag:server"] }],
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

      expect(answer.status).toBe(403);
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

it.effect.prop(
  "enrolment model: repeats are no-ops, new keys rotate, old keys are refused, and every old row forwards to the newest",
  [
    Arbitrary.schema(
      Schema.Array(
        Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 }))
      ).check(Schema.isMaxLength(12))
    ),
  ],
  ([keys]) =>
    Effect.gen(function* model() {
      const { call, issuer } = yield* harness(peers);

      const history: string[] = [];

      for (const index of keys) {
        const fingerprint = fingerprintOf(keyFor(index));

        const before = issuer.calls;

        const answer = yield* call(
          allowed,
          "POST",
          "/enrol",
          JSON.stringify(keyFor(index))
        );

        const position = history.indexOf(fingerprint);

        if (position !== -1 && position < history.length - 1) {
          expect(answer.status).toBe(409);
          expect(answer.body).toContain("KeyRetired");
          expect(issuer.calls).toBe(before);

          continue;
        }

        expect(answer.status).toBe(200);

        const body = Schema.decodeUnknownSync(Answer)(answer.body);

        if (position === history.length - 1 && position !== -1) {
          expect(body.rotated).toBe(false);
          expect(issuer.calls).toBe(before);
        } else {
          history.push(fingerprint);

          expect(body.rotated).toBe(true);
        }

        expect(body.generation).toBe(history.length);
        expect(body.name).toBe(generationName(alias, history.length));
        expect(body.forwarding).toBe("ok");

        for (let generation = 1; generation < history.length; generation += 1) {
          expect(issuer.successor.get(generationName(alias, generation))).toBe(
            body.name
          );
        }

        expect(issuer.successor.has(body.name)).toBe(false);
      }
    }),
  { arbitrary: { runs: 40 } }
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

const Entry = Schema.Struct({
  argv: Schema.Array(
    Schema.Literals([
      "node",
      "/old/apps/ratking-mcp/bin/ratking-mcp.ts",
      "/kit/current/ratking-mcp.mjs",
      "/old/tools/grokbox/ensure.sh",
      "tailscaled",
      "bash",
      "--as",
      "grokbot/example",
    ])
  ).check(Schema.isMinLength(1)),
  pid: Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 2 })),
  uid: Schema.Literals([1000, 1001]),
});

it.prop(
  "stale-process selection takes only this uid's old kit processes, never the current kit, tailscaled or spared pids",
  [Arbitrary.schema(Schema.Array(Entry).check(Schema.isMaxLength(12)))],
  ([entries]) => {
    const spare = new Set([2, 3]);

    const chosen = staleProcesses(entries, {
      keep: "/kit/current",
      spare,
      uid: 1000,
    });

    for (const entry of entries) {
      const line = entry.argv.join(" ");

      const old = line.includes("/old/");

      const expected =
        entry.uid === 1000 &&
        !spare.has(entry.pid) &&
        !line.includes("/kit/current") &&
        entry.argv[0] !== "tailscaled" &&
        old;

      expect(chosen.includes(entry)).toBe(expected);
    }
  }
);
