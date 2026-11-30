/* oxlint-disable typescript/promise-function-async, promise/prefer-await-to-callbacks -- Express, Node HTTP and the official MCP SDK are the callback boundary. */
// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off globalDate:off -- The official MCP SDK's Express listener is the Promise boundary; rate windows read wall time there.
import { createServer } from "node:http";

import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Option, Schedule, Schema } from "effect";
import type { Redacted } from "effect";
import type { McpTest } from "effect/ai";
import express from "express";
import type { NextFunction, Request, Response } from "express";

import type { HostedConfig } from "./config.ts";
import { checkPublicUrl, limits } from "./config.ts";
import { FULL_SCOPE, Grants, grantsLayer, PROBE_SCOPE } from "./grants.ts";
import type { ClientRecord } from "./grants.ts";
import type { CallLog } from "./log.ts";
import { sessionBridge } from "./mcp.ts";
import { consentPage, oauthProvider } from "./provider.ts";
import { PUBLIC_CLIENT_GRANTS } from "./wire.ts";

const rpcError = (
  res: Response,
  status: number,
  code: number,
  message: string
) => {
  res
    .status(status)
    .json({ error: { code, message }, id: null, jsonrpc: "2.0" });
};

const GrantExtra = Schema.Struct({ grantId: Schema.String });

const ConsentForm = Schema.Struct({
  code: Schema.String,
  request: Schema.String,
});

const Listening = Schema.Struct({ port: Schema.Int });

const HttpStatus = Schema.Struct({ status: Schema.Int });

const grantOf = (auth: AuthInfo) =>
  Option.match(Schema.decodeUnknownOption(GrantExtra)(auth.extra), {
    onNone: () => "",
    onSome: (extra) => extra.grantId,
  });

const windowLimiter = (perMinute: number) => {
  const windows = new Map<string, { count: number; start: number }>();

  return (key: string, now: number) => {
    const found = windows.get(key);

    if (found === undefined || now - found.start >= 60_000) {
      windows.set(key, { count: 1, start: now });

      return 0;
    }

    found.count += 1;

    return found.count > perMinute
      ? Math.ceil((found.start + 60_000 - now) / 1000)
      : 0;
  };
};

const preregisteredRecord = (
  client: NonNullable<HostedConfig["preregisteredClients"]>[number]
) => {
  const record: ClientRecord = {
    client_id: client.client_id,
    grant_types: [...PUBLIC_CLIENT_GRANTS],
    redirect_uris: [...client.redirect_uris],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  return client.client_name === undefined
    ? record
    : { ...record, client_name: client.client_name };
};

export interface HostedOptions {
  readonly client: McpTest.Client;
  readonly config: HostedConfig;
  readonly identity: string;
  readonly log: CallLog;
  readonly signingKey: Redacted.Redacted;
}

export const startHosted = Effect.fn("RatkingMcp.startHosted")(
  function* startHosted(options: HostedOptions) {
    const { config, log } = options;

    const settings = limits(config);

    const http = createServer();

    const address = yield* Effect.acquireRelease(
      Effect.callback<Option.Option<typeof Listening.Type>>((resume) => {
        http.listen(config.listen.port, config.listen.host, () => {
          resume(
            Effect.succeed(
              Schema.decodeUnknownOption(Listening)(http.address())
            )
          );
        });
      }),
      () =>
        Effect.callback<boolean>((resume) => {
          http.closeAllConnections();

          http.close(() => {
            resume(Effect.succeed(true));
          });
        })
    );

    const port = Option.match(address, {
      onNone: () => config.listen.port,
      onSome: (bound) => bound.port,
    });

    const publicUrl = yield* checkPublicUrl(
      config.publicUrl ?? `http://${config.listen.host}:${port}/`
    );

    const resourceUrl = new URL("/mcp", publicUrl);

    const preregistered = (config.preregisteredClients ?? []).map((client) =>
      preregisteredRecord(client)
    );

    const grants = yield* Grants.use(Effect.succeed).pipe(
      Effect.provide(
        grantsLayer({
          accessTokenSeconds: settings.accessTokenSeconds,
          identity: options.identity,
          preregistered,
          redirectUriAllowlist: [
            ...config.redirectUriAllowlist,
            ...preregistered.flatMap((client) => client.redirect_uris),
          ],
          refreshTokenSeconds: settings.refreshTokenSeconds,
          resource: resourceUrl.href,
          signingKey: options.signingKey,
          stateDirectory: config.stateDirectory,
        })
      )
    );

    const { consent, provider } = oauthProvider(grants, log);

    const sessions = sessionBridge({ client: options.client, grants, log });

    yield* Effect.addFinalizer(() => sessions.closeAll);

    const limited = windowLimiter(settings.rateLimitPerMinute);

    const fork = Effect.runForkWith(yield* Effect.context());

    const app = express();

    app.disable("x-powered-by");

    app.set("trust proxy", "loopback");

    app.use(
      mcpAuthRouter({
        issuerUrl: publicUrl,
        provider,
        resourceName: "Rat King mail",
        resourceServerUrl: resourceUrl,
        scopesSupported: [FULL_SCOPE],
      })
    );

    const consentAnswer = (req: Request, res: Response) =>
      Effect.gen(function* answer() {
        const form = Schema.decodeUnknownOption(ConsentForm)(req.body);

        const request = Option.match(form, {
          onNone: () => "",
          onSome: (value) => value.request,
        });

        const result = yield* Effect.promise(() =>
          consent({
            code: Option.match(form, {
              onNone: () => "",
              onSome: (value) => value.code,
            }),
            request,
          })
        );

        res.set("Cache-Control", "no-store");

        if (result.kind === "approved") {
          res.redirect(302, result.location);

          return;
        }

        if (result.kind === "expired") {
          res
            .status(400)
            .type("text")
            .send(
              "This approval request expired. Start the connection again from your client."
            );

          return;
        }

        res
          .status(200)
          .type("html")
          .send(
            consentPage({
              clientName: result.clientName,
              error: result.reason,
              identity: grants.identity,
              redirectHost: result.redirectHost,
              request,
            })
          );
      });

    app.post(
      "/consent",
      express.urlencoded({ extended: false, limit: "4kb" }),
      (req: Request, res: Response) => {
        fork(consentAnswer(req, res));
      }
    );

    const bearer = requireBearerAuth({
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
      verifier: provider,
    });

    const audit = (req: Request, res: Response, next: NextFunction) => {
      res.on("finish", () => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          log.event({
            event: "auth",
            method: req.method,
            outcome: `refused:${res.statusCode}`,
          });
        }
      });

      next();
    };

    const rate = (req: Request, res: Response, next: NextFunction) => {
      const key = req.auth === undefined ? "anonymous" : grantOf(req.auth);

      const retry = limited(key, Date.now());

      if (retry > 0) {
        log.event({
          client: req.auth?.clientId ?? null,
          event: "limit",
          grant: key,
          outcome: "refused:RateLimited",
        });

        res.set("Retry-After", String(retry));

        rpcError(res, 429, -32_000, "Rate limit reached; retry later.");

        return;
      }

      next();
    };

    const body = express.json({ limit: settings.maxBodyBytes });

    const mcpAnswer = (req: Request, res: Response) =>
      Effect.gen(function* answer() {
        const { auth } = req;

        if (auth === undefined) {
          rpcError(res, 401, -32_001, "Unauthorized");

          return;
        }

        const caller = {
          clientId: auth.clientId,
          grantId: grantOf(auth),
          scope: auth.scopes.includes(PROBE_SCOPE) ? PROBE_SCOPE : FULL_SCOPE,
        };

        const sessionId = req.get("mcp-session-id");

        if (sessionId !== undefined) {
          const session = sessions.sessions.get(sessionId);

          if (session === undefined) {
            rpcError(res, 404, -32_001, "Session not found");

            return;
          }

          if (session.caller.grantId !== caller.grantId) {
            rpcError(res, 403, -32_001, "Session belongs to another grant");

            return;
          }

          yield* Effect.promise(() =>
            session.transport.handleRequest(req, res, req.body)
          );

          return;
        }

        if (req.method !== "POST" || !isInitializeRequest(req.body)) {
          rpcError(res, 400, -32_000, "Initialize first; no session id given");

          return;
        }

        const opened = yield* Effect.promise(() => sessions.open(caller));

        const parsed = Schema.decodeUnknownOption(Schema.Json)(req.body);

        yield* Effect.promise(() =>
          opened.handle(req, res, Option.getOrNull(parsed))
        );
      });

    app.all("/mcp", audit, bearer, rate, body, (req, res) => {
      fork(mcpAnswer(req, res));
    });

    app.use(
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Express's error boundary hands over whatever a middleware threw; only its numeric status is read.
      (error: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
          next(error);

          return;
        }

        const status = Option.match(
          Schema.decodeUnknownOption(HttpStatus)(error),
          { onNone: () => 500, onSome: (value) => value.status }
        );

        log.event({ event: "http", outcome: `refused:${status}` });

        rpcError(
          res,
          status,
          -32_000,
          status === 413 ? "Request body too large" : "Request refused"
        );
      }
    );

    http.on("request", (req, res) => {
      app(req, res);
    });

    yield* Effect.promise(() => sessions.watch()).pipe(
      Effect.repeat(Schedule.spaced(`${settings.inboxPollSeconds} seconds`)),
      Effect.forkScoped
    );

    log.event({
      event: "listen",
      exposure: config.exposure,
      identity: options.identity,
      port,
      resource: resourceUrl.href,
    });

    return { grants, port, publicUrl, resourceUrl, sessions };
  }
);
