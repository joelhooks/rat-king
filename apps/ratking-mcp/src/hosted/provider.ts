/* oxlint-disable typescript/promise-function-async -- The official MCP SDK's OAuth provider interface is the Promise boundary. */
// @effect-diagnostics asyncFunction:off -- The official MCP SDK's OAuth provider interface is the Promise boundary.
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  AccessDeniedError,
  InvalidClientError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import type { Response } from "express";

import { ClientRecord, GrantRefused, idRef, randomToken } from "./grants.ts";
import type { GrantsService } from "./grants.ts";
import type { CallLog } from "./log.ts";

const oauthErrors: Record<
  GrantRefused["code"],
  (reason: string) => OAuthError
> = {
  access_denied: (reason) => new AccessDeniedError(reason),
  invalid_client: (reason) => new InvalidClientError(reason),
  invalid_client_metadata: (reason) => new InvalidClientMetadataError(reason),
  invalid_grant: (reason) => new InvalidGrantError(reason),
  invalid_request: (reason) => new InvalidRequestError(reason),
  invalid_target: (reason) => new InvalidTargetError(reason),
  server_error: (reason) => new ServerError(reason),
  unverified: (reason) => new InvalidTokenError(reason),
};

const errorFor = (refused: GrantRefused) =>
  oauthErrors[refused.code](refused.reason);

export const run = async <A>(effect: Effect.Effect<A, GrantRefused>) => {
  const exit = await Effect.runPromiseExit(effect);

  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  const failure = Cause.squash(exit.cause);

  throw Schema.is(GrantRefused)(failure)
    ? errorFor(failure)
    : new ServerError("Grant state failed");
};

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

interface Pending {
  failures: number;
  readonly clientId: string;
  readonly clientName: string;
  readonly codeChallenge: string;
  readonly expiresAt: number;
  readonly redirectUri: string;
  readonly resource: string;
  readonly state: string | undefined;
}

const CONSENT_SECONDS = 600;

export const CONSENT_ATTEMPTS = 5;

export const CONSENT_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const PAGE_STYLE =
  "font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem";

export const messagePage = (title: string, text: string) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title></head>
<body style="${PAGE_STYLE}">
<h1>${escape(title)}</h1>
<p>${escape(text)}</p>
</body>
</html>`;

export const redirectPage = (location: string) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escape(location)}"><title>Rat King: approved</title></head>
<body style="${PAGE_STYLE}">
<h1>Approved</h1>
<p>Returning you to <a href="${escape(location)}">your client</a>.</p>
</body>
</html>`;

export const consentPage = (input: {
  readonly clientId: string;
  readonly clientName: string;
  readonly error?: string;
  readonly identity: string;
  readonly redirectHost: string;
  readonly request: string;
}) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rat King: approve connector</title></head>
<body style="${PAGE_STYLE}">
<h1>Approve a Rat King connector</h1>
<p>A client wants to read and send Rat King mail as <strong>${escape(input.identity)}</strong>.</p>
<dl>
<dt>Client id</dt><dd><code>${escape(input.clientId)}</code></dd>
<dt>Returns to</dt><dd><code>${escape(input.redirectHost)}</code></dd>
<dt>Name (supplied by the client, unverified)</dt><dd>${escape(input.clientName)}</dd>
</dl>
<p>Approve only if the client id matches the one the desk named when it sent your code. The code works only for that client.</p>
<p>Enter the one-time code the desk sent you over Rat King. Five wrong codes void this approval request; start again from your client after that.</p>
${input.error === undefined ? "" : `<p role="alert" style="color:#b00020">${escape(input.error)}</p>`}
<form method="post" action="/consent">
<input type="hidden" name="request" value="${escape(input.request)}">
<label>One-time code <input name="code" autocomplete="one-time-code" required autofocus></label>
<button type="submit">Approve</button>
</form>
</body>
</html>`;

const asClient = (client: ClientRecord): OAuthClientInformationFull => {
  const full: OAuthClientInformationFull = {
    client_id: client.client_id,
    redirect_uris: [...client.redirect_uris],
  };

  if (client.client_id_issued_at !== undefined) {
    full.client_id_issued_at = client.client_id_issued_at;
  }

  if (client.client_name !== undefined) {
    full.client_name = client.client_name;
  }

  if (client.grant_types !== undefined) {
    full.grant_types = [...client.grant_types];
  }

  if (client.response_types !== undefined) {
    full.response_types = [...client.response_types];
  }

  if (client.scope !== undefined) {
    full.scope = client.scope;
  }

  if (client.token_endpoint_auth_method !== undefined) {
    full.token_endpoint_auth_method = client.token_endpoint_auth_method;
  }

  return full;
};

const reasonOf = (cause: Cause.Cause<GrantRefused>) => {
  const failure = Cause.squash(cause);

  return Schema.is(GrantRefused)(failure)
    ? failure.reason
    : "Consent failed; try again.";
};

export const oauthProvider = (grants: GrantsService, log: CallLog) => {
  const pending = new Map<string, Pending>();

  const clientsStore: OAuthRegisteredClientsStore = {
    getClient: async (clientId) => {
      const found = await run(grants.getClient(clientId));

      return Option.isSome(found) ? asClient(found.value) : undefined;
    },
    registerClient: async (client) => {
      const decoded = Schema.decodeUnknownOption(ClientRecord)(client);

      if (Option.isNone(decoded)) {
        throw new InvalidClientMetadataError("Client metadata is incomplete");
      }

      log.event({
        client: idRef(decoded.value.client_id),
        clientName: decoded.value.client_name?.slice(0, 100) ?? null,
        event: "register",
        redirectUris: decoded.value.redirect_uris,
        tokenEndpointAuthMethod:
          decoded.value.token_endpoint_auth_method ?? null,
      });

      return asClient(await run(grants.registerClient(decoded.value)));
    },
  };

  const authorize = (
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ) => {
    log.event({
      client: idRef(client.client_id),
      event: "authorize",
      redirectUri: params.redirectUri,
      resource: params.resource?.href ?? null,
      scopes: params.scopes ?? [],
    });

    if (!grants.allowedRedirect(params.redirectUri)) {
      throw new InvalidRequestError(
        "Redirect URI is not on this server's allowlist"
      );
    }

    if (
      params.resource !== undefined &&
      params.resource.href !== grants.resource
    ) {
      throw new InvalidTargetError("Tokens here are only for this server");
    }

    if ((params.scopes ?? []).some((scope) => scope !== "ratking")) {
      throw new InvalidRequestError("Only the ratking scope is offered");
    }

    const request = randomToken();

    pending.set(request, {
      clientId: client.client_id,
      clientName: client.client_name ?? client.client_id,
      codeChallenge: params.codeChallenge,
      expiresAt: performance.now() + CONSENT_SECONDS * 1000,
      failures: 0,
      redirectUri: params.redirectUri,
      resource: grants.resource,
      state: params.state,
    });

    res
      .status(200)
      .set(CONSENT_HEADERS)
      .type("html")
      .send(
        consentPage({
          clientId: client.client_id,
          clientName: client.client_name ?? client.client_id,
          identity: grants.identity,
          redirectHost: new URL(params.redirectUri).host,
          request,
        })
      );

    return Promise.resolve();
  };

  const refused = (found: Pending, reason: string) => {
    found.failures += 1;

    log.event({
      attempts: found.failures,
      client: idRef(found.clientId),
      event: "consent",
      outcome: "refused",
    });

    return found.failures >= CONSENT_ATTEMPTS
      ? ({ kind: "voided" } as const)
      : ({
          clientId: found.clientId,
          clientName: found.clientName,
          kind: "retry",
          reason,
          redirectHost: new URL(found.redirectUri).host,
        } as const);
  };

  const consent = async (input: {
    readonly code: string;
    readonly request: string;
  }) => {
    const found = pending.get(input.request);

    if (found === undefined || found.expiresAt < performance.now()) {
      pending.delete(input.request);

      return { kind: "expired" } as const;
    }

    const checked = await Effect.runPromiseExit(
      grants.checkConsentCode(input.code, found.clientId)
    );

    if (Exit.isFailure(checked)) {
      const outcome = refused(found, reasonOf(checked.cause));

      if (outcome.kind === "voided") {
        pending.delete(input.request);
      }

      return outcome;
    }

    const code = await run(
      grants.issueCode({
        challenge: found.codeChallenge,
        clientId: found.clientId,
        identity: checked.value,
        redirectUri: found.redirectUri,
        resource: found.resource,
      })
    );

    const target = new URL(found.redirectUri);

    target.searchParams.set("code", code);

    if (found.state !== undefined) {
      target.searchParams.set("state", found.state);
    }

    const page = redirectPage(target.href);

    const redeemed = await Effect.runPromiseExit(
      grants.redeemConsentCode(input.code, found.clientId)
    );

    if (Exit.isFailure(redeemed)) {
      await Effect.runPromise(grants.discardCode(code));

      const outcome = refused(found, reasonOf(redeemed.cause));

      if (outcome.kind === "voided") {
        pending.delete(input.request);
      }

      return outcome;
    }

    pending.delete(input.request);

    log.event({
      client: idRef(found.clientId),
      event: "consent",
      outcome: "approved",
    });

    return { kind: "approved", page } as const;
  };

  const prune = () => {
    const now = performance.now();

    for (const [request, found] of pending) {
      if (found.expiresAt < now) {
        pending.delete(request);
      }
    }

    return pending.size;
  };

  const provider: OAuthServerProvider = {
    authorize,
    challengeForAuthorizationCode: async (client, code) => {
      const found = await run(grants.pendingCode(client.client_id, code));

      return found.challenge;
    },
    clientsStore,
    exchangeAuthorizationCode: (
      client,
      code,
      _verifier,
      redirectUri,
      resource
    ) =>
      run(
        grants.exchangeCode({
          clientId: client.client_id,
          code,
          redirectUri,
          resource: resource?.href,
        })
      ),
    exchangeRefreshToken: (client, refreshToken, _scopes, resource) =>
      run(
        grants.refresh({
          clientId: client.client_id,
          refreshToken,
          resource: resource?.href,
        })
      ),
    revokeToken: async (
      client: OAuthClientInformationFull,
      request: OAuthTokenRevocationRequest
    ) => {
      const revoked = await run(
        grants.revokeToken(client.client_id, request.token)
      );

      log.event({
        client: idRef(client.client_id),
        event: "revoke",
        outcome: revoked ? "revoked" : "ignored",
      });
    },
    verifyAccessToken: async (token): Promise<AuthInfo> => {
      const verified = await run(grants.verify(token));

      return {
        clientId: verified.clientId,
        expiresAt: verified.expiresAt,
        extra: { grantId: verified.grantId, identity: verified.identity },
        resource: new URL(verified.resource),
        scopes: [verified.scope],
        token,
      };
    },
  };

  const clientOf = (request: string) => pending.get(request)?.clientId;

  return { clientOf, consent, provider, prune };
};
