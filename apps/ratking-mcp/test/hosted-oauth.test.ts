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

const grantsFor = (stateDirectory: string, identity: string, seconds = 60) =>
  Grants.use(Effect.succeed).pipe(
    Effect.provide(
      grantsLayer({
        accessTokenSeconds: seconds,
        identity,
        maxClients: 200,
        preregistered: [],
        redirectUriAllowlist: [REDIRECT],
        refreshTokenSeconds: 3600,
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

const Registered = Schema.Struct({ client_id: Schema.String });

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

const register = (origin: URL, redirect: string) =>
  http(new URL("/register", origin), {
    body: JSON.stringify({
      client_name: "property-client",
      grant_types: [...PUBLIC_CLIENT_GRANTS],
      redirect_uris: [redirect],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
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
      expect(authorization.token_endpoint_auth_methods_supported).toContain(
        "none"
      );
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
  "the token endpoint refuses any code verifier but the one whose S256 challenge began the flow",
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

      const right = yield* exchange(verifier);

      expect(right.status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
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

      const sent = yield* refusedCall(() =>
        client.callTool({
          arguments: { message: "x", summary: "x", to: "peer" },
          name: "send",
        })
      );

      expect(sent).toContain("may only call whoami");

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
