/* oxlint-disable typescript/promise-function-async -- The official MCP SDK client and its server internals are the Promise boundary under test. */
// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- PKCE challenges hash with Node's SHA-256, as clients do; SDK notification handlers are async callbacks.
import { createHash } from "node:crypto";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type { Notification } from "@modelcontextprotocol/sdk/types.js";
import { Cause, Effect, Exit, FileSystem, Option, Schema } from "effect";
import { expect } from "vitest";

import { mail } from "../../ratking-cli/test/fixture.ts";
import type { Mail } from "../../ratking-cli/test/fixture.ts";
import { ListenFailed } from "../src/hosted/app.ts";
import type { HostedConfig } from "../src/hosted/config.ts";
import { FULL_SCOPE } from "../src/hosted/grants.ts";
import { INBOX_URI } from "../src/hosted/mcp.ts";
import { CONSENT_ATTEMPTS, CONSENT_HEADERS } from "../src/hosted/provider.ts";
import { ACCESS_FIELD, REFRESH_FIELD } from "../src/hosted/wire.ts";
import {
  approvedLocation,
  bearerClient,
  hosted,
  http,
  REDIRECT,
  requestOf,
  textOf,
} from "./hosted.ts";

const PRE_CLIENT = "preregistered-client";

const PRE_REDIRECT = "http://127.0.0.1:9/pre-callback";

const preregistered: Partial<HostedConfig> = {
  preregisteredClients: [
    {
      client_id: PRE_CLIENT,
      client_name: "Preregistered",
      redirect_uris: [PRE_REDIRECT],
    },
  ],
};

const VERIFIER = "v".repeat(43);

const startAuthorization = (origin: URL) => {
  const authorize = new URL("/authorize", origin);

  authorize.search = new URLSearchParams({
    client_id: PRE_CLIENT,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: PRE_REDIRECT,
    resource: new URL("/mcp", origin).href,
    response_type: "code",
    state: "s1",
  }).toString();

  return http(authorize);
};

const submit = (
  origin: URL,
  request: string,
  code: string,
  browserOrigin?: string
) =>
  http(new URL("/consent", origin), {
    body: new URLSearchParams({ code, request }),
    headers: browserOrigin === undefined ? {} : { origin: browserOrigin },
    method: "POST",
    redirect: "manual",
  });

const JSON_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

const initialize = (
  resource: URL,
  accessToken: string,
  headers: Readonly<Record<string, string>> = {}
) =>
  http(resource, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "raw", version: "1" },
        protocolVersion: "2025-06-18",
      },
    }),
    headers: {
      ...JSON_HEADERS,
      ...headers,
      authorization: `Bearer ${accessToken}`,
    },
    method: "POST",
  });

const ping = (resource: URL, accessToken: string, sessionId: string) =>
  http(resource, {
    body: JSON.stringify({ id: 2, jsonrpc: "2.0", method: "ping" }),
    headers: {
      ...JSON_HEADERS,
      authorization: `Bearer ${accessToken}`,
      "mcp-protocol-version": "2025-06-18",
      "mcp-session-id": sessionId,
    },
    method: "POST",
  });

const fullGrant = (server: Effect.Success<ReturnType<typeof hosted>>) =>
  server.grants.createGrant({
    clientId: PRE_CLIENT,
    identity: "tester",
    resource: server.resourceUrl.href,
    scope: FULL_SCOPE,
  });

const expectConsentHeaders = (response: Response) => {
  for (const [name, value] of Object.entries(CONSENT_HEADERS)) {
    expect(response.headers.get(name)).toBe(value);
  }
};

it.live(
  "a preregistered client is approved through a 200 page that carries the strict CSP and navigates to its callback with the code and state, and the code exchanges",
  () =>
    Effect.gen(function* approval() {
      const server = yield* hosted([], preregistered);

      const opened = yield* startAuthorization(server.origin);

      expectConsentHeaders(opened);

      const request = requestOf(yield* textOf(opened));

      const wrong = yield* submit(server.origin, request, "WRONGCODE000");

      expect(wrong.status).toBe(200);

      expectConsentHeaders(wrong);

      expect(yield* textOf(wrong)).toContain("wrong, used or expired");

      const code = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        PRE_CLIENT
      );

      const approved = yield* submit(
        server.origin,
        request,
        code,
        server.origin.origin
      );

      expect(approved.status).toBe(200);

      expectConsentHeaders(approved);

      const location = approvedLocation(yield* textOf(approved));

      expect(Option.isSome(location)).toBe(true);

      const target = Option.getOrElse(location, () => new URL(REDIRECT));

      expect(`${target.origin}${target.pathname}`).toBe(PRE_REDIRECT);
      expect(target.searchParams.get("state")).toBe("s1");

      const exchanged = yield* http(new URL("/token", server.origin), {
        body: new URLSearchParams({
          client_id: PRE_CLIENT,
          code: target.searchParams.get("code") ?? "",
          code_verifier: VERIFIER,
          grant_type: "authorization_code",
          redirect_uri: PRE_REDIRECT,
        }),
        method: "POST",
      });

      expect(exchanged.status).toBe(200);

      const authorizationCode = target.searchParams.get("code") ?? "";

      expect(authorizationCode).not.toBe("");
      expect(server.lines.join("\n")).not.toContain(authorizationCode);

      const reused = yield* submit(server.origin, request, code);

      expect(reused.status).toBe(400);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "opaque browser origins can post consent only with a live request and the right code",
  () =>
    Effect.gen(function* opaque() {
      const server = yield* hosted([], preregistered);

      const request = requestOf(
        yield* textOf(yield* startAuthorization(server.origin))
      );

      const code = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        PRE_CLIENT
      );

      const foreign = yield* submit(
        server.origin,
        request,
        code,
        "https://foreign.example.invalid"
      );

      expect(foreign.status).toBe(403);

      const unbound = yield* submit(
        server.origin,
        "unknown-request",
        code,
        "null"
      );

      expect(unbound.status).toBe(400);

      const refused = yield* submit(
        server.origin,
        request,
        "WRONGCODE000",
        "null"
      );

      expect(Option.isNone(approvedLocation(yield* textOf(refused)))).toBe(
        true
      );

      const approved = yield* submit(server.origin, request, code, "null");

      expect(approved.status).toBe(200);
      expect(Option.isSome(approvedLocation(yield* textOf(approved)))).toBe(
        true
      );

      const grant = yield* fullGrant(server);

      const mcp = yield* initialize(
        server.resourceUrl,
        grant.tokens[ACCESS_FIELD],
        { origin: "null" }
      );

      expect(mcp.status).toBe(403);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "wrong codes void only the request they were made against, a code still works on a fresh request, and one source is rate-limited",
  () =>
    Effect.gen(function* voiding() {
      const server = yield* hosted([], {
        ...preregistered,
        consentAttemptsPerMinute: CONSENT_ATTEMPTS + 1,
      });

      const code = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        PRE_CLIENT
      );

      const attacked = requestOf(
        yield* textOf(yield* startAuthorization(server.origin))
      );

      const statuses: number[] = [];

      for (let attempt = 0; attempt < CONSENT_ATTEMPTS; attempt += 1) {
        statuses.push(
          (yield* submit(server.origin, attacked, `WRONG${attempt}`)).status
        );
      }

      expect(statuses.at(-1)).toBe(400);

      expect((yield* submit(server.origin, attacked, code)).status).toBe(400);

      const fresh = requestOf(
        yield* textOf(yield* startAuthorization(server.origin))
      );

      const approved = yield* submit(server.origin, fresh, code);

      expect(approved.status).toBe(200);

      expect(Option.isSome(approvedLocation(yield* textOf(approved)))).toBe(
        true
      );

      const third = requestOf(
        yield* textOf(yield* startAuthorization(server.origin))
      );

      const limited = yield* submit(server.origin, third, "AGAIN");

      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      expectConsentHeaders(limited);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live.prop(
  "concurrent redemptions of one consent code succeed exactly once",
  [Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 2 }))],
  ([racers]) =>
    Effect.gen(function* race() {
      const server = yield* hosted([]);

      const code = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        PRE_CLIENT
      );

      const exits = yield* Effect.all(
        Array.from({ length: racers }, () =>
          Effect.exit(server.grants.redeemConsentCode(code, PRE_CLIENT))
        ),
        { concurrency: "unbounded" }
      );

      expect(exits.filter(Exit.isSuccess)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.live(
  "a foreign Origin is refused before a session opens, and the server's own origin is accepted",
  () =>
    Effect.gen(function* origin() {
      const server = yield* hosted([]);

      const created = yield* fullGrant(server);

      const foreign = yield* initialize(
        server.resourceUrl,
        created.tokens[ACCESS_FIELD],
        { origin: "https://attacker.example.invalid" }
      );

      expect(foreign.status).toBe(403);

      expect(server.sessions.sessions.size).toBe(0);

      const own = yield* initialize(
        server.resourceUrl,
        created.tokens[ACCESS_FIELD],
        { origin: server.origin.origin }
      );

      expect(own.status).toBe(200);

      expect(server.sessions.sessions.size).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "idle sessions expire unless a stream is open, each grant keeps at most its cap, and sessions answer only their own grant",
  () =>
    Effect.gen(function* lifecycle() {
      const server = yield* hosted([], {
        sessionIdleSeconds: 1,
        sessionsPerGrant: 2,
      });

      const created = yield* fullGrant(server);

      const access = created.tokens[ACCESS_FIELD];

      const ids: string[] = [];

      for (let index = 0; index < 3; index += 1) {
        const opened = yield* initialize(server.resourceUrl, access);

        ids.push(opened.headers.get("mcp-session-id") ?? "");
      }

      expect(server.sessions.sessions.size).toBe(2);

      expect(
        (yield* ping(server.resourceUrl, access, ids[0] ?? "")).status
      ).toBe(404);

      const other = yield* fullGrant(server);

      expect(
        (yield* ping(
          server.resourceUrl,
          other.tokens[ACCESS_FIELD],
          ids[2] ?? ""
        )).status
      ).toBe(403);

      yield* bearerClient(server.resourceUrl, other.tokens[ACCESS_FIELD]);

      yield* Effect.sleep("1200 millis");

      const closed = yield* Effect.promise(() => server.sessions.sweep());

      expect(closed).toBe(2);

      expect(server.sessions.sessions.size).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "one session whose notification fails is dropped and the others still hear new mail",
  () =>
    Effect.gen(function* fanOut() {
      const mails: Mail[] = [];

      const server = yield* hosted(mails);

      const healthy = yield* fullGrant(server);

      const broken = yield* fullGrant(server);

      const received: Notification[] = [];

      const listener = yield* bearerClient(
        server.resourceUrl,
        healthy.tokens[ACCESS_FIELD]
      );

      listener.fallbackNotificationHandler = async (notification) => {
        await Promise.resolve();

        received.push(notification);
      };

      const failing = yield* bearerClient(
        server.resourceUrl,
        broken.tokens[ACCESS_FIELD]
      );

      yield* Effect.promise(() =>
        failing.subscribeResource({ uri: INBOX_URI })
      );

      yield* Effect.promise(() =>
        listener.subscribeResource({ uri: INBOX_URI })
      );

      for (const session of server.sessions.sessions.values()) {
        if (session.caller.grantId === broken.record.grantId) {
          session.server.server.sendResourceUpdated = () =>
            Promise.reject(new Error("stream gone"));
        }
      }

      mails.push(
        yield* mail(server.who, 1, "accepted", {
          body: "fanout",
          cc: [],
          kind: "ask",
          thread: "thread-f",
        })
      );

      yield* Effect.promise(() => server.sessions.watch());

      yield* Effect.sleep("300 millis");

      expect(received).toEqual([
        {
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: INBOX_URI },
        },
      ]);

      expect(
        [...server.sessions.sessions.values()].map(
          (session) => session.caller.grantId
        )
      ).toEqual([healthy.record.grantId]);

      expect(
        server.lines.some((line) => line.includes('"outcome":"dropped:Error"'))
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "a rejected session handler answers 500 and is logged, and a taken port fails startup with ListenFailed",
  () =>
    Effect.gen(function* failures() {
      const server = yield* hosted([]);

      const created = yield* fullGrant(server);

      server.sessions.open = () => Promise.reject(new Error("broken"));

      const answered = yield* initialize(
        server.resourceUrl,
        created.tokens[ACCESS_FIELD]
      );

      expect(answered.status).toBe(500);

      expect(
        server.lines.some(
          (line) =>
            line.includes('"event":"http"') && line.includes('"route":"mcp"')
        )
      ).toBe(true);

      const taken = yield* Effect.exit(
        hosted([], { listen: { host: "127.0.0.1", port: server.port } })
      );

      expect(
        Exit.isFailure(taken) &&
          Option.exists(Cause.findErrorOption(taken.cause), (failure) =>
            Schema.is(ListenFailed)(failure)
          )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live(
  "/revoke answers 200 either way but revokes only for the exact live token",
  () =>
    Effect.gen(function* revocation() {
      const server = yield* hosted([], preregistered);

      const created = yield* fullGrant(server);

      const revokeWith = (token: string) =>
        http(new URL("/revoke", server.origin), {
          body: new URLSearchParams({ client_id: PRE_CLIENT, token }),
          method: "POST",
        });

      const guessed = yield* revokeWith(
        `rkrt.${created.record.grantId}.guessed`
      );

      expect(guessed.status).toBe(200);

      expect(
        Option.isSome(yield* server.grants.state.grant(created.record.grantId))
      ).toBe(true);

      const exact = yield* revokeWith(created.tokens[REFRESH_FIELD]);

      expect(exact.status).toBe(200);

      expect(
        Option.isNone(yield* server.grants.state.grant(created.record.grantId))
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live.prop(
  "the listen line reports what Serve actually exposes, and an open Funnel on a tailnet config is flagged",
  [Schema.Literals(["tailnet", "public", "unmapped", "failing"])],
  ([served]) =>
    Effect.gen(function* exposure() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      const key = "mcp.example.invalid:8443";

      const status = {
        AllowFunnel: served === "public" ? { [key]: true } : {},
        TCP: { "8443": { HTTPS: true } },
        Web:
          served === "unmapped"
            ? {}
            : {
                [key]: {
                  Handlers: { "/mcp": { Proxy: "http://127.0.0.1/mcp" } },
                },
              },
      };

      const script = `${directory}/tailscale`;

      yield* fs.writeFileString(
        script,
        served === "failing"
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\nprintf '%s' '${JSON.stringify(status)}'\n`,
        { mode: 0o755 }
      );

      const server = yield* hosted([], {
        publicUrl: "https://mcp.example.invalid:8443/",
        tailscale: script,
      });

      const listen = server.lines.find((line) =>
        line.includes('"event":"listen"')
      );

      const expected = served === "failing" ? "unknown" : served;

      expect(listen).toContain(`"exposure":"${expected}"`);

      expect(
        server.lines.some((line) =>
          line.includes("mismatch:FunnelOpenButConfigSaysTailnet")
        )
      ).toBe(served === "public");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);
