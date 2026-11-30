// @effect-diagnostics asyncFunction:off globalFetch:off -- The official MCP SDK client and fetch are the Promise boundary the probe exercises.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Clock, Effect, Option, Schema } from "effect";

import { PROBE_CLIENT_ID } from "./grants.ts";
import { bridgeTransport } from "./transport.ts";
import { ACCESS_FIELD, REFRESH_FIELD } from "./wire.ts";

export class ProbeFailed extends Schema.TaggedError<ProbeFailed>()(
  "ProbeFailed",
  { reason: Schema.String, step: Schema.String }
) {}

const step = <A>(name: string, attempt: () => Promise<A>, reason: string) =>
  Effect.tryPromise({
    catch: (cause) =>
      new ProbeFailed({
        reason: `${reason}${cause instanceof Error ? `: ${cause.message.slice(0, 200)}` : ""}`,
        step: name,
      }),
    try: attempt,
  });

const json = async (response: Response) => {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const parsed: unknown = await response.json();

  return parsed;
};

const Identity = Schema.Struct({ did: Schema.String, name: Schema.String });

const Refused = Schema.Struct({ failed: Schema.String });

export const probe = Effect.fn("RatkingMcp.probe")(function* probe(input: {
  readonly url: string;
  readonly refreshToken: string;
  readonly tokenOrigin?: string;
  readonly timeoutMs?: number;
}) {
  const started = yield* Clock.currentTimeMillis;

  const signal = AbortSignal.timeout(input.timeoutMs ?? 15_000);

  const origin = URL.parse(input.url);

  if (origin === null) {
    return yield* new ProbeFailed({
      reason: "Expected an MCP origin URL",
      step: "resource-metadata",
    });
  }

  const resource = new URL("/mcp", origin);

  const local = URL.parse(input.tokenOrigin ?? origin.origin);

  if (
    local === null ||
    !["http:", "https:"].includes(local.protocol) ||
    !["127.0.0.1", "[::1]"].includes(local.hostname) ||
    local.username !== "" ||
    local.password !== "" ||
    local.pathname !== "/" ||
    local.search !== "" ||
    local.hash !== ""
  ) {
    return yield* new ProbeFailed({
      reason: "Set --token-origin to the numeric loopback listener origin",
      step: "token",
    });
  }

  const protectedResource = yield* step(
    "resource-metadata",
    async () =>
      OAuthProtectedResourceMetadataSchema.parse(
        await json(
          await fetch(
            new URL("/.well-known/oauth-protected-resource/mcp", origin),
            { signal }
          )
        )
      ),
    "Protected resource metadata missing or malformed"
  );

  if (protectedResource.resource !== resource.href) {
    return yield* new ProbeFailed({
      reason: `Metadata names resource ${protectedResource.resource}`,
      step: "resource-metadata",
    });
  }

  const issuer = protectedResource.authorization_servers?.[0] ?? origin.href;

  const authorization = yield* step(
    "authorization-metadata",
    async () =>
      OAuthMetadataSchema.parse(
        await json(
          await fetch(
            new URL("/.well-known/oauth-authorization-server", issuer),
            { signal }
          )
        )
      ),
    "Authorization server metadata missing or malformed"
  );

  if (authorization.token_endpoint !== new URL("/token", origin).href) {
    return yield* new ProbeFailed({
      reason: "Metadata names an unexpected token endpoint",
      step: "authorization-metadata",
    });
  }

  const tokens = yield* step(
    "token",
    async () =>
      OAuthTokensSchema.parse(
        await json(
          await fetch(new URL("/token", local), {
            body: new URLSearchParams({
              client_id: PROBE_CLIENT_ID,
              grant_type: REFRESH_FIELD,
              [REFRESH_FIELD]: input.refreshToken,
              resource: resource.href,
            }),
            method: "POST",
            redirect: "error",
            signal,
          })
        )
      ),
    "Token endpoint refused the probe refresh token"
  );

  const name = yield* step(
    "whoami",
    async () => {
      const client = new Client({
        name: "ratking-mcp-probe",
        version: "0.1.0",
      });

      const transport = new StreamableHTTPClientTransport(resource, {
        requestInit: {
          headers: { Authorization: `Bearer ${tokens[ACCESS_FIELD]}` },
          signal,
        },
      });

      try {
        await client.connect(bridgeTransport(transport));

        const result = await client.callTool({
          arguments: {},
          name: "whoami",
        });

        const listed = Schema.decodeUnknownOption(Identity)(
          result.structuredContent
        );

        if (result.isError === true || Option.isNone(listed)) {
          throw new Error(
            Option.match(
              Schema.decodeUnknownOption(Refused)(result.structuredContent),
              {
                onNone: () => "unexpected result",
                onSome: (refused) => `refused ${refused.failed}`,
              }
            )
          );
        }

        return listed.value.name;
      } finally {
        await transport.terminateSession().catch(() => null);

        await client.close();
      }
    },
    "MCP whoami call failed"
  );

  const finished = yield* Clock.currentTimeMillis;

  return { latencyMs: finished - started, name, ok: true as const };
});
