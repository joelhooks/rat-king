import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  createOAuthMetadata,
  mcpAuthMetadataRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { Option, Schema } from "effect";
import express from "express";
import type { Request } from "express";

import { callerKey, directLoopback } from "./caller.ts";
import { FULL_SCOPE, PROBE_CLIENT_ID } from "./grants.ts";

const ClientIdForm = Schema.Struct({ client_id: Schema.String });

const oauthClient = (request: Request) =>
  Option.match(
    Schema.decodeUnknownOption(ClientIdForm)(
      request.method === "GET" ? request.query : request.body
    ),
    { onNone: () => "anonymous", onSome: (form) => form.client_id }
  );

const keyGenerator = (request: Request) =>
  callerKey(request, `client:${oauthClient(request)}`);

export const oauthRouter = (input: {
  readonly issuer: URL;
  readonly provider: OAuthServerProvider;
  readonly resource: URL;
  readonly tokenBudget: number;
}) => {
  const { issuer, provider, resource, tokenBudget } = input;

  const router = express.Router();

  const oauthMetadata = createOAuthMetadata({
    issuerUrl: issuer,
    provider,
    scopesSupported: [FULL_SCOPE],
  });

  router.use(
    mcpAuthMetadataRouter({
      oauthMetadata: {
        ...oauthMetadata,
        token_endpoint_auth_methods_supported: ["none"],
      },
      resourceName: "Rat King mail",
      resourceServerUrl: resource,
      scopesSupported: [FULL_SCOPE],
    })
  );

  router.use(
    "/register",
    clientRegistrationHandler({
      clientsStore: provider.clientsStore,
      rateLimit: {
        keyGenerator: (request: Request) => callerKey(request, "registration"),
      },
    })
  );

  router.use(
    "/authorize",
    authorizationHandler({ provider, rateLimit: { keyGenerator } })
  );

  router.use(
    "/revoke",
    revocationHandler({ provider, rateLimit: { keyGenerator } })
  );

  router.post(
    "/token",
    express.urlencoded({ extended: false }),
    (request, response, next) => {
      if (
        oauthClient(request) === PROBE_CLIENT_ID &&
        !directLoopback(request)
      ) {
        response.status(403).json({ error: "invalid_client" });

        return;
      }

      next();
    }
  );

  router.use(
    "/token",
    tokenHandler({
      provider,
      rateLimit: {
        keyGenerator: (request: Request) =>
          oauthClient(request) === PROBE_CLIENT_ID
            ? "probe"
            : keyGenerator(request),
        max: tokenBudget,
        windowMs: 15 * 60 * 1000,
      },
    })
  );

  return router;
};
