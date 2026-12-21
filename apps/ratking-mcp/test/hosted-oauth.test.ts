/* oxlint-disable typescript/promise-function-async -- The official MCP SDK's HTTP surface is the boundary under test. */
// @effect-diagnostics nodeBuiltinImport:off -- PKCE challenges hash with Node's SHA-256, as clients do.
import { createHash } from "node:crypto";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AgentName } from "@rat-king/ratking-client/name";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Option,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { probeGrant, revoke } from "../src/hosted/admin.ts";
import {
  FULL_SCOPE,
  Grants,
  grantsLayer,
  REFRESH_GRACE_SECONDS,
} from "../src/hosted/grants.ts";
import type { GrantRefused } from "../src/hosted/grants.ts";
import { INBOX_URI } from "../src/hosted/mcp.ts";
import { probe } from "../src/hosted/probe.ts";
import {
  ACCESS_FIELD,
  PUBLIC_CLIENT_GRANTS,
  REFRESH_FIELD,
} from "../src/hosted/wire.ts";
import {
  approvedLocation,
  bearerClient,
  bodyOf,
  configFor,
  hosted,
  http,
  OAuthFailure,
  REDIRECT,
  requestOf,
  SIGNING_KEY,
  textOf,
} from "./hosted.ts";

const RESOURCE = "https://mcp.example.invalid/mcp";

const grantsFor = (
  stateDirectory: string,
  identity: string,
  seconds = 60,
  refreshSeconds = 3600,
  refreshAbsoluteSeconds?: number
) =>
  Grants.use(Effect.succeed).pipe(
    Effect.provide(
      grantsLayer({
        accessTokenSeconds: seconds,
        identity,
        maxClients: 200,
        preregistered: [],
        redirectUriAllowlist: [REDIRECT],
        refreshAbsoluteSeconds,
        refreshTokenSeconds: refreshSeconds,
        resource: RESOURCE,
        signingKey: Redacted.make(SIGNING_KEY),
        stateDirectory,
      })
    )
  );

const refusal = <A>(exit: Exit.Exit<A, GrantRefused>) =>
  Exit.isFailure(exit)
    ? Option.toArray(Cause.findErrorOption(exit.cause)).map(
        (refused) => refused.code
      )
    : [];

const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const Verifier = Schema.String.check(
  Schema.isMinLength(43),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9._~-]+$/u)
);

const Segment = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(20),
  Schema.isPattern(/^[a-z0-9]+$/u)
);

const Registered = Schema.Struct({
  client_id: Schema.String,
  token_endpoint_auth_method: Schema.Literal("none"),
});

const Issued = Schema.Struct({ [ACCESS_FIELD]: Schema.String });

const JSON_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

const authorizationCode = Effect.fn("Test.authorizationCode")(
  function* authorizationCode(
    origin: URL,
    clientId: string,
    verifier: string,
    consentCode: string
  ) {
    const authorize = new URL("/authorize", origin);

    authorize.search = new URLSearchParams({
      client_id: clientId,
      code_challenge: challengeOf(verifier),
      code_challenge_method: "S256",
      redirect_uri: REDIRECT,
      resource: new URL("/mcp", origin).href,
      response_type: "code",
      state: "xyz",
    }).toString();

    const page = yield* textOf(yield* http(authorize));

    const request = requestOf(page);

    const consent = yield* http(new URL("/consent", origin), {
      body: new URLSearchParams({ code: consentCode, request }),
      method: "POST",
      redirect: "manual",
    });

    const location = Option.getOrElse(
      approvedLocation(yield* textOf(consent)),
      () => new URL(REDIRECT)
    );

    return {
      code: location.searchParams.get("code") ?? "",
      state: location.searchParams.get("state"),
    };
  }
);

const register = (origin: URL, redirect: string, method?: "none") =>
  http(new URL("/register", origin), {
    body: JSON.stringify({
      client_name: "property-client",
      grant_types: [...PUBLIC_CLIENT_GRANTS],
      redirect_uris: [redirect],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

const token = (origin: URL, fields: Record<string, string>) =>
  http(new URL("/token", origin), {
    body: new URLSearchParams(fields),
    method: "POST",
  });

const rpc = (
  resource: URL,
  accessToken: string,
  message: Schema.Json,
  sessionId?: string
) =>
  http(resource, {
    body: JSON.stringify(message),
    headers:
      sessionId === undefined
        ? { ...JSON_HEADERS, authorization: `Bearer ${accessToken}` }
        : {
            ...JSON_HEADERS,
            authorization: `Bearer ${accessToken}`,
            "mcp-protocol-version": "2025-06-18",
            "mcp-session-id": sessionId,
          },
    method: "POST",
  });

it.live(
  "metadata documents follow RFC 9728 and RFC 8414 as the SDK parses them, and an unauthenticated MCP call points at them",
  () =>
    Effect.gen(function* metadata() {
      const server = yield* hosted([]);

      const resourceResponse = yield* http(
        new URL("/.well-known/oauth-protected-resource/mcp", server.origin)
      );

      const resource = OAuthProtectedResourceMetadataSchema.parse(
        yield* bodyOf(Schema.Unknown, resourceResponse)
      );

      const authorizationResponse = yield* http(
        new URL("/.well-known/oauth-authorization-server", server.origin)
      );

      const authorization = OAuthMetadataSchema.parse(
        yield* bodyOf(Schema.Unknown, authorizationResponse)
      );

      expect(resource.resource).toBe(server.resourceUrl.href);
      expect(resource.authorization_servers).toEqual([server.origin.href]);
      expect(authorization.issuer).toBe(server.origin.href);
      expect(authorization.code_challenge_methods_supported).toEqual(["S256"]);
      expect(authorization.token_endpoint_auth_methods_supported).toEqual([
        "none",
      ]);
      expect(authorization.registration_endpoint).toBe(
        new URL("/register", server.origin).href
      );
      expect(authorization.grant_types_supported).toEqual(PUBLIC_CLIENT_GRANTS);

      const anonymous = yield* http(server.resourceUrl, {
        body: "{}",
        headers: { "content-type": "application/json" },
        method: "POST",
      });

      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toContain(
        `resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", server.origin).href}"`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live.prop(
  "dynamic registration accepts only public clients with allowlisted redirect URIs",
  [Segment],
  ([segment]) =>
    Effect.gen(function* registration() {
      const server = yield* hosted([]);

      const allowed = yield* register(server.origin, REDIRECT);

      const refused = yield* register(
        server.origin,
        `https://${segment}.example.invalid/callback`
      );

      expect(allowed.status).toBe(201);

      expect(
        (yield* bodyOf(Registered, allowed)).token_endpoint_auth_method
      ).toBe("none");

      expect(refused.status).toBe(400);

      expect((yield* bodyOf(OAuthFailure, refused)).error).toBe(
        "invalid_client_metadata"
      );

      const confidential = yield* http(new URL("/register", server.origin), {
        body: JSON.stringify({
          client_name: "confidential-client",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "client_secret_post",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

      expect(confidential.status).toBe(400);

      expect((yield* bodyOf(OAuthFailure, confidential)).error).toBe(
        "invalid_client_metadata"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live.prop(
  "only the matching S256 verifier can exchange a code, and two concurrent exchanges yield one success",
  [Verifier, Verifier],
  ([verifier, guess]) =>
    Effect.gen(function* pkce() {
      if (verifier === guess) {
        return;
      }

      const server = yield* hosted([]);

      const registered = yield* bodyOf(
        Registered,
        yield* register(server.origin, REDIRECT)
      );

      const consent = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        registered.client_id
      );

      const { code, state } = yield* authorizationCode(
        server.origin,
        registered.client_id,
        verifier,
        consent
      );

      expect(state).toBe("xyz");

      const exchange = (codeVerifier: string) =>
        token(server.origin, {
          client_id: registered.client_id,
          code,
          code_verifier: codeVerifier,
          grant_type: "authorization_code",
          redirect_uri: REDIRECT,
        });

      const wrong = yield* exchange(guess);

      expect(wrong.status).toBe(400);

      expect((yield* bodyOf(OAuthFailure, wrong)).error).toBe("invalid_grant");

      const responses = yield* Effect.all(
        [exchange(verifier), exchange(verifier)],
        { concurrency: "unbounded" }
      );

      expect(
        responses.map((response) => response.status).toSorted((a, b) => a - b)
      ).toEqual([200, 400]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live(
  "a consent code bound to one client cannot approve another client and remains usable by its owner",
  () =>
    Effect.gen(function* binding() {
      const server = yield* hosted([]);

      const add = () =>
        register(server.origin, REDIRECT, "none").pipe(
          Effect.flatMap((response) => bodyOf(Registered, response))
        );

      const own = yield* add();

      const other = yield* add();

      const consent = yield* server.grants.state.mintConsentCode(
        "tester",
        600,
        own.client_id
      );

      const verifier = "v".repeat(43);

      const refused = yield* authorizationCode(
        server.origin,
        other.client_id,
        verifier,
        consent
      );

      expect(refused.code).toBe("");

      const approved = yield* authorizationCode(
        server.origin,
        own.client_id,
        verifier,
        consent
      );

      expect(approved.code).not.toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "token limits use the Serve source when forwarded and fall back to client id",
  () =>
    Effect.gen(function* budgets() {
      const server = yield* hosted([], { tokenRequestsPer15Minutes: 1 });

      const exchange = (clientId: string, source?: string) =>
        http(new URL("/token", server.origin), {
          body: new URLSearchParams({
            client_id: clientId,
            grant_type: REFRESH_FIELD,
            [REFRESH_FIELD]: "not-issued",
          }),
          headers: source === undefined ? {} : { "x-forwarded-for": source },
          method: "POST",
        });

      const attempts = [
        yield* exchange("a", "198.51.100.1"),
        yield* exchange("b", "198.51.100.1"),
        yield* exchange("a", "198.51.100.2"),
        yield* exchange("a"),
        yield* exchange("a"),
        yield* exchange("b"),
      ];

      expect(attempts.map((attempt) => attempt.status === 429)).toEqual([
        false,
        true,
        false,
        false,
        true,
        false,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "forwarded probe exchanges cannot spend the direct loopback budget",
  () =>
    Effect.gen(function* localProbe() {
      const publicUrl = "https://connector.example.invalid:8443/";

      const server = yield* hosted([], {
        publicUrl,
        tokenRequestsPer15Minutes: 1,
      });

      const local = new URL(`http://127.0.0.1:${server.port}/token`);

      const fs = yield* FileSystem.FileSystem;

      const tokenFile = `${server.grantState}/out`;

      yield* probeGrant(
        { ...configFor(server.grantState), publicUrl },
        "tester",
        1,
        tokenFile
      );

      const refreshToken = (yield* fs.readFileString(tokenFile)).trim();

      const exchange = (headers: Record<string, string>) =>
        http(local, {
          body: new URLSearchParams({
            client_id: "ratking-probe",
            grant_type: REFRESH_FIELD,
            [REFRESH_FIELD]: refreshToken,
            resource: server.resourceUrl.href,
          }),
          headers,
          method: "POST",
        });

      const refused = yield* exchange({
        host: server.origin.host,
        "x-forwarded-for": "198.51.100.1",
      });

      expect(refused.status).toBe(403);
      expect((yield* exchange({})).status).toBe(200);
      expect((yield* exchange({})).status).toBe(429);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "register, authorize and revoke keep forwarded and local caller budgets separate",
  () =>
    Effect.gen(function* endpointBudgets() {
      const server = yield* hosted([]);

      const endpoints = [
        { count: 20, method: "POST", path: "/register" },
        { count: 100, method: "GET", path: "/authorize" },
        { count: 50, method: "POST", path: "/revoke" },
      ];

      for (const endpoint of endpoints) {
        const request = (source?: string, clientId = "first") => {
          const url = new URL(endpoint.path, server.origin);

          const fields = new URLSearchParams({ client_id: clientId });

          if (endpoint.method === "GET") {
            url.search = fields.toString();
          }

          return http(url, {
            body: endpoint.method === "POST" ? fields : null,
            headers: source === undefined ? {} : { "x-forwarded-for": source },
            method: endpoint.method,
            redirect: "manual",
          }).pipe(Effect.tap((response) => textOf(response)));
        };

        for (let index = 0; index < endpoint.count; index += 1) {
          const response = yield* request("198.51.100.1");

          expect(response.status).not.toBe(429);
          expect((yield* request()).status).not.toBe(429);
        }

        expect((yield* request("198.51.100.1", "second")).status).toBe(429);
        expect((yield* request("198.51.100.2")).status).not.toBe(429);
        expect((yield* request()).status).toBe(429);

        const otherLocal = yield* request(undefined, "second");

        expect(otherLocal.status === 429).toBe(endpoint.path === "/register");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "an absolute refresh cap wins over continued use, and a foreign client cannot refresh the grant",
  () =>
    Effect.gen(function* absolute() {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const grants = yield* grantsFor(directory, "tester", 60, 100, 40);

      const grant = yield* grants.createGrant({
        clientId: "owner",
        identity: "tester",
        resource: RESOURCE,
        scope: FULL_SCOPE,
      });

      const refresh = (clientId: string, refreshToken: string) =>
        grants.refresh({ clientId, refreshToken, resource: RESOURCE });

      expect(
        refusal(
          yield* Effect.exit(refresh("other", grant.tokens[REFRESH_FIELD]))
        )
      ).toEqual(["invalid_grant"]);

      yield* TestClock.adjust("30 seconds");

      const latest = yield* refresh("owner", grant.tokens[REFRESH_FIELD]);

      yield* TestClock.adjust("11 seconds");

      expect(
        refusal(yield* Effect.exit(refresh("owner", latest[REFRESH_FIELD])))
      ).toEqual(["invalid_grant"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a refresh every 20 days keeps a grant alive for a year, but 31 idle days expires it",
  () =>
    Effect.gen(function* sliding() {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const grants = yield* grantsFor(directory, "tester", 60, 30 * 86_400);

      const input = {
        clientId: "client",
        identity: "tester",
        resource: RESOURCE,
        scope: FULL_SCOPE,
      } satisfies Parameters<typeof grants.createGrant>[0];

      const active = yield* grants.createGrant(input);

      const idle = yield* grants.createGrant(input);

      const refresh = (refreshToken: string) =>
        grants.refresh({
          clientId: input.clientId,
          refreshToken,
          resource: RESOURCE,
        });

      let latest = active.tokens;

      for (let cycle = 0; cycle < 19; cycle += 1) {
        yield* TestClock.adjust("20 days");

        latest = yield* refresh(latest[REFRESH_FIELD]);
      }

      yield* grants.verify(latest[ACCESS_FIELD]);

      expect(
        refusal(yield* Effect.exit(refresh(idle.tokens[REFRESH_FIELD])))
      ).toEqual(["invalid_grant"]);

      yield* TestClock.adjust("31 days");

      expect(
        refusal(yield* Effect.exit(refresh(latest[REFRESH_FIELD])))
      ).toEqual(["invalid_grant"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "housekeeping deletes expired state but keeps active grants and their clients",
  () =>
    Effect.gen(function* housekeeping() {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const grants = yield* grantsFor(directory, "tester");

      const add = (clientId: string) =>
        grants.registerClient({
          client_id: clientId,
          redirect_uris: [REDIRECT],
        });

      yield* add("active");

      yield* add("unused");

      const create = (seconds: number) =>
        grants.createGrant({
          clientId: "active",
          identity: "tester",
          refreshTokenSeconds: seconds,
          resource: RESOURCE,
          scope: FULL_SCOPE,
        });

      const active = yield* create(7 * 86_400);

      const expired = yield* create(60);

      const revoked = yield* create(60);

      yield* grants.state.revokeGrant(revoked.record.grantId);

      const consent = yield* grants.state.mintConsentCode(
        "tester",
        60,
        "active"
      );

      yield* TestClock.adjust("25 hours");

      expect(yield* grants.prune).toEqual({
        clients: 1,
        codes: 0,
        consent: 1,
        grants: 1,
        tombstones: 1,
      });

      expect(Option.isSome(yield* grants.getClient("active"))).toBe(true);
      expect(Option.isNone(yield* grants.getClient("unused"))).toBe(true);
      expect(
        Option.isSome(yield* grants.state.grant(active.record.grantId))
      ).toBe(true);
      expect(
        Option.isNone(yield* grants.state.grant(expired.record.grantId))
      ).toBe(true);
      expect(
        refusal(yield* Effect.exit(grants.checkConsentCode(consent, "active")))
      ).toEqual(["access_denied"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live("concurrent registrations cannot exceed the dynamic-client cap", () =>
  Effect.gen(function* capacity() {
    const clientId = "known-client";

    const server = yield* hosted([], {
      maxClients: 2,
      preregisteredClients: [
        { client_id: clientId, redirect_uris: [REDIRECT] },
      ],
    });

    const requests = Array.from({ length: 4 }, () =>
      register(server.origin, REDIRECT, "none")
    );

    const responses = yield* Effect.all(requests, { concurrency: "unbounded" });

    expect(
      responses.map((response) => response.status).toSorted((a, b) => a - b)
    ).toEqual([201, 201, 400, 400]);

    const consent = yield* server.grants.state.mintConsentCode(
      "tester",
      600,
      clientId
    );

    const verifier = "v".repeat(43);

    const { code } = yield* authorizationCode(
      server.origin,
      clientId,
      verifier,
      consent
    );

    const result = yield* token(server.origin, {
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT,
    });

    expect(result.status).toBe(200);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "access tokens stop working once expired or revoked; concurrent and retried refreshes inside the grace window get the same rotated token; a guess changes nothing; a replay after the window revokes the grant",
  [Schema.Int.check(Schema.isBetween({ maximum: 3600, minimum: 1 }))],
  ([seconds]) =>
    Effect.gen(function* lifecycle() {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const grants = yield* grantsFor(directory, "tester", seconds);

      const make = () =>
        grants.createGrant({
          clientId: "client",
          identity: "tester",
          resource: RESOURCE,
          scope: FULL_SCOPE,
        });

      const expiring = yield* make();

      yield* grants.verify(expiring.tokens[ACCESS_FIELD]);

      yield* TestClock.adjust(`${seconds} seconds`);

      expect(
        refusal(
          yield* Effect.exit(grants.verify(expiring.tokens[ACCESS_FIELD]))
        )
      ).toEqual(["unverified"]);

      const revoked = yield* make();

      yield* grants.state.revokeGrant(revoked.record.grantId);

      expect(
        refusal(yield* Effect.exit(grants.verify(revoked.tokens[ACCESS_FIELD])))
      ).toEqual(["unverified"]);

      expect(
        refusal(
          yield* Effect.exit(
            grants.refresh({
              clientId: "client",
              refreshToken: revoked.tokens[REFRESH_FIELD],
              resource: undefined,
            })
          )
        )
      ).toEqual(["invalid_grant"]);

      const stolen = yield* make();

      const refreshWith = (refreshToken: string) =>
        grants.refresh({
          clientId: "client",
          refreshToken,
          resource: RESOURCE,
        });

      const [first, second] = yield* Effect.all(
        [
          refreshWith(stolen.tokens[REFRESH_FIELD]),
          refreshWith(stolen.tokens[REFRESH_FIELD]),
        ],
        { concurrency: "unbounded" }
      );

      expect(first[REFRESH_FIELD]).not.toBe(stolen.tokens[REFRESH_FIELD]);

      expect(second[REFRESH_FIELD]).toBe(first[REFRESH_FIELD]);

      const guess = `rkrt.${stolen.record.grantId}.not-a-real-token`;

      expect(refusal(yield* Effect.exit(refreshWith(guess)))).toEqual([
        "invalid_grant",
      ]);

      expect(yield* grants.revokeToken("client", guess)).toBe(false);

      expect(
        Option.isSome(yield* grants.state.grant(stolen.record.grantId))
      ).toBe(true);

      yield* TestClock.adjust(`${REFRESH_GRACE_SECONDS + 1} seconds`);

      expect(
        refusal(yield* Effect.exit(refreshWith(stolen.tokens[REFRESH_FIELD])))
      ).toEqual(["invalid_grant"]);

      expect(
        refusal(yield* Effect.exit(refreshWith(first[REFRESH_FIELD])))
      ).toEqual(["invalid_grant"]);

      expect(
        refusal(yield* Effect.exit(grants.verify(first[ACCESS_FIELD])))
      ).toEqual(["unverified"]);

      const kept = yield* make();

      expect(
        yield* grants.revokeToken("client", kept.tokens[REFRESH_FIELD])
      ).toBe(true);

      expect(
        refusal(yield* Effect.exit(grants.verify(kept.tokens[ACCESS_FIELD])))
      ).toEqual(["unverified"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "refresh tokens, consent codes and authorization codes are refused once their lifetime passes",
  [Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 1 }))],
  ([seconds]) =>
    Effect.gen(function* expiry() {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const grants = yield* grantsFor(directory, "tester");

      const created = yield* grants.createGrant({
        clientId: "client",
        identity: "tester",
        refreshTokenSeconds: seconds,
        resource: RESOURCE,
        scope: FULL_SCOPE,
      });

      const consent = yield* grants.state.mintConsentCode(
        "tester",
        seconds,
        "client"
      );

      const authorization = yield* grants.issueCode({
        challenge: "challenge",
        clientId: "client",
        identity: "tester",
        redirectUri: REDIRECT,
        resource: RESOURCE,
      });

      yield* grants.checkConsentCode(consent, "client");

      yield* grants.pendingCode("client", authorization);

      yield* TestClock.adjust(`${Math.max(seconds, 60) + 1} seconds`);

      expect(
        refusal(
          yield* Effect.exit(
            grants.refresh({
              clientId: "client",
              refreshToken: created.tokens[REFRESH_FIELD],
              resource: RESOURCE,
            })
          )
        )
      ).toEqual(["invalid_grant"]);

      expect(
        refusal(yield* Effect.exit(grants.redeemConsentCode(consent, "client")))
      ).toEqual(["access_denied"]);

      expect(
        refusal(yield* Effect.exit(grants.pendingCode("client", authorization)))
      ).toEqual(["invalid_grant"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "a token or consent code bound to one identity is refused by a server acting as any other",
  [AgentName, AgentName],
  ([owner, other]) =>
    Effect.gen(function* scoping() {
      if (owner === other) {
        return;
      }

      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const mine = yield* grantsFor(directory, owner);

      const theirs = yield* grantsFor(directory, other);

      const created = yield* mine.createGrant({
        clientId: "client",
        identity: owner,
        resource: RESOURCE,
        scope: FULL_SCOPE,
      });

      expect((yield* mine.verify(created.tokens[ACCESS_FIELD])).identity).toBe(
        owner
      );

      expect(
        refusal(yield* Effect.exit(theirs.verify(created.tokens[ACCESS_FIELD])))
      ).toEqual(["unverified"]);

      expect(
        refusal(
          yield* Effect.exit(
            theirs.refresh({
              clientId: "client",
              refreshToken: created.tokens[REFRESH_FIELD],
              resource: undefined,
            })
          )
        )
      ).toEqual(["invalid_grant"]);

      const code = yield* mine.state.mintConsentCode(owner, 600, "client");

      expect(
        refusal(yield* Effect.exit(theirs.redeemConsentCode(code, "client")))
      ).toEqual(["access_denied"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.live.prop(
  "each grant gets exactly its per-minute budget of MCP requests, then 429 with Retry-After",
  [Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 }))],
  ([perMinute]) =>
    Effect.gen(function* limit() {
      const server = yield* hosted([], { rateLimitPerMinute: perMinute });

      const created = yield* server.grants.createGrant({
        clientId: "client",
        identity: "tester",
        resource: server.resourceUrl.href,
        scope: FULL_SCOPE,
      });

      const call = () =>
        rpc(server.resourceUrl, created.tokens[ACCESS_FIELD], {
          id: 1,
          jsonrpc: "2.0",
          method: "ping",
        });

      for (let index = 0; index < perMinute; index += 1) {
        expect((yield* call()).status).not.toBe(429);
      }

      const limited = yield* call();

      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live(
  "an authenticated MCP body over the cap is refused with 413 before it reaches a tool",
  () =>
    Effect.gen(function* cap() {
      const server = yield* hosted([], { maxBodyBytes: 512 });

      const created = yield* server.grants.createGrant({
        clientId: "client",
        identity: "tester",
        resource: server.resourceUrl.href,
        scope: FULL_SCOPE,
      });

      const response = yield* rpc(
        server.resourceUrl,
        created.tokens[ACCESS_FIELD],
        {
          id: 1,
          jsonrpc: "2.0",
          method: "initialize",
          params: { padding: "x".repeat(2048) },
        }
      );

      expect(response.status).toBe(413);
      expect(server.lines.some((line) => line.includes('"event":"tool"'))).toBe(
        false
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

const refusedCall = <A>(attempt: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => (cause instanceof Error ? cause.message : "rejected"),
    try: attempt,
  }).pipe(
    Effect.match({
      onFailure: (message) => message,
      onSuccess: () => "accepted",
    })
  );

it.live(
  "the health probe passes on the client's real path with a probe-only grant, leaves no session behind, and its token can neither send nor read or watch the inbox",
  () =>
    Effect.gen(function* health() {
      const server = yield* hosted([]);

      const config = {
        ...configFor(server.grantState),
        publicUrl: server.origin.href,
      };

      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      const tokenFile = `${directory}/probe.token`;

      const issued = yield* probeGrant(config, "tester", 30, tokenFile);

      expect(issued.tokenFile).toBe(tokenFile);

      const refreshToken = (yield* fs.readFileString(tokenFile)).trim();

      const mode = (yield* fs.stat(tokenFile)).mode % 0o1000;

      expect(mode).toBe(0o600);

      const passed = yield* probe({ refreshToken, url: server.origin.href });

      expect(passed.ok).toBe(true);
      expect(passed.name).toBe("tester");
      expect(server.sessions.sessions.size).toBe(0);

      const access = yield* bodyOf(
        Issued,
        yield* token(server.origin, {
          client_id: "ratking-probe",
          grant_type: REFRESH_FIELD,
          [REFRESH_FIELD]: refreshToken,
        })
      );

      const client = yield* bearerClient(
        server.resourceUrl,
        access[ACCESS_FIELD]
      );

      const resources = yield* Effect.promise(() => client.listResources());

      expect(resources.resources).toEqual([]);

      const refusals = [
        yield* refusedCall(() => client.readResource({ uri: INBOX_URI })),
        yield* refusedCall(() => client.subscribeResource({ uri: INBOX_URI })),
        yield* refusedCall(() =>
          client.unsubscribeResource({ uri: INBOX_URI })
        ),
      ];

      for (const refused of refusals) {
        expect(refused).toContain("may not read or watch the inbox");
      }

      const listed = yield* Effect.promise(() => client.listTools());
      expect(listed.tools.map(({ name }) => name)).toEqual(["whoami"]);

      const write = { message: "x", summary: "x", to: "peer" };

      for (const name of ["send", "ask"]) {
        const denied = yield* refusedCall(() =>
          client.callTool({ arguments: write, name })
        );

        expect(denied).toContain("may only call whoami");
      }

      const indirect = yield* refusedCall(() =>
        client.callTool({
          arguments: { ...write, action: "ask" },
          name: "whoami",
        })
      );

      expect(indirect).toContain("Invalid parameters for tool 'whoami'");
      expect(server.fake.sends).toEqual([]);
      expect(server.fake.calls.some(({ nsid }) => nsid.endsWith(".send"))).toBe(
        false
      );

      const pending = yield* refusedCall(() =>
        client.callTool({ arguments: {}, name: "pending" })
      );

      expect(pending).toContain("may only call whoami");

      const resourceLines = server.lines.filter((line) =>
        line.includes('"event":"resource"')
      );

      expect(resourceLines).toHaveLength(1);
      expect(resourceLines[0]).toContain('"outcome":"refused:Scope"');

      yield* revoke(config, { grant: issued.grantId });

      const failed = yield* Effect.flip(
        probe({ refreshToken, url: server.origin.href })
      );

      expect(failed.step).toBe("token");

      expect(server.lines.join("\n")).not.toContain(refreshToken);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live("the probe fails when the mailbox list endpoint is down", () =>
  Effect.gen(function* mailbox() {
    const server = yield* hosted([], {}, true);

    const fs = yield* FileSystem.FileSystem;

    const tokenFile = `${server.grantState}/out`;

    const config = {
      ...configFor(server.grantState),
      publicUrl: server.origin.href,
    };

    yield* probeGrant(config, "tester", 1, tokenFile);

    const refreshToken = (yield* fs.readFileString(tokenFile)).trim();

    const failure = yield* Effect.flip(
      probe({ refreshToken, url: server.origin.href })
    );

    expect(failure.step).toBe("whoami");
    expect(failure.reason).toContain("Mailbox health check failed");
    expect(server.sessions.sessions.size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live(
  "a hundred probe cycles end with no open sessions",
  () =>
    Effect.gen(function* leak() {
      const server = yield* hosted([], {
        rateLimitPerMinute: 10_000,
        tokenRequestsPer15Minutes: 10_000,
      });

      const config = {
        ...configFor(server.grantState),
        publicUrl: server.origin.href,
      };

      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      yield* probeGrant(config, "tester", 30, `${directory}/probe.token`);

      const refreshToken = (yield* fs.readFileString(
        `${directory}/probe.token`
      )).trim();

      for (let cycle = 0; cycle < 100; cycle += 1) {
        yield* probe({ refreshToken, url: server.origin.href });
      }

      expect(server.sessions.sessions.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);
