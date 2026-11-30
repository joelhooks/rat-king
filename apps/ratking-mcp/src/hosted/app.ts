/* oxlint-disable typescript/promise-function-async, promise/prefer-await-to-callbacks -- Express, Node HTTP and the official MCP SDK are the callback boundary. */
// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- The official MCP SDK's Express listener is the Promise boundary.
import { createServer } from "node:http";

import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Cause, Effect, Option, Schedule, Schema } from "effect";
import type { Redacted } from "effect";
import type { McpTest } from "effect/ai";
import express from "express";
import type { NextFunction, Request, Response } from "express";

import { callerKey, windowLimiter } from "./caller.ts";
import type { HostedConfig } from "./config.ts";
import { checkPublicUrl, limits } from "./config.ts";
import { readExposure } from "./exposure.ts";
import {
  FULL_SCOPE,
  Grants,
  grantsLayer,
  idRef,
  PROBE_CLIENT_ID,
  PROBE_SCOPE,
} from "./grants.ts";
import type { ClientRecord } from "./grants.ts";
import type { CallLog } from "./log.ts";
import { sessionBridge } from "./mcp.ts";
import {
  CONSENT_HEADERS,
  consentPage,
  messagePage,
  oauthProvider,
} from "./provider.ts";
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

const ClientIdForm = Schema.Struct({ client_id: Schema.String });

const clientIdOf = (body: Request["body"]) =>
  Option.match(Schema.decodeUnknownOption(ClientIdForm)(body), {
    onNone: () => "anonymous",
    onSome: (form) => form.client_id,
  });

const ConsentForm = Schema.Struct({
  code: Schema.String,
  request: Schema.String,
});

const Listening = Schema.Struct({ port: Schema.Int });

const HttpStatus = Schema.Struct({ status: Schema.Int });

const ErrorCode = Schema.Struct({ code: Schema.String });

export class ListenFailed extends Schema.TaggedError<ListenFailed>()(
  "ListenFailed",
  { reason: Schema.String }
) {}

const grantOf = (auth: AuthInfo) =>
  Option.match(Schema.decodeUnknownOption(GrantExtra)(auth.extra), {
    onNone: () => "",
    onSome: (extra) => extra.grantId,
  });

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

const page = (res: Response, status: number, html: string) => {
  res.status(status).set(CONSENT_HEADERS).type("html").send(html);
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
      Effect.callback<Option.Option<typeof Listening.Type>, ListenFailed>(
        (resume) => {
          http.once("error", (error) => {
            resume(
              Effect.fail(
                new ListenFailed({
                  reason: Option.match(
                    Schema.decodeUnknownOption(ErrorCode)(error),
                    {
                      onNone: () => "The listener could not start",
                      onSome: (failure) =>
                        `The listener could not start: ${failure.code}`,
                    }
                  ),
                })
              )
            );
          });

          http.listen(config.listen.port, config.listen.host, () => {
            resume(
              Effect.succeed(
                Schema.decodeUnknownOption(Listening)(http.address())
              )
            );
          });
        }
      ),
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
          maxClients: settings.maxClients,
          preregistered,
          redirectUriAllowlist: [
            ...config.redirectUriAllowlist,
            ...preregistered.flatMap((client) => client.redirect_uris),
          ],
          refreshAbsoluteSeconds: config.refreshAbsoluteSeconds,
          refreshTokenSeconds: settings.refreshTokenSeconds,
          resource: resourceUrl.href,
          signingKey: options.signingKey,
          stateDirectory: config.stateDirectory,
        })
      )
    );

    const oauth = oauthProvider(grants, log);

    const sessions = sessionBridge({
      client: options.client,
      grants,
      idleSeconds: settings.sessionIdleSeconds,
      log,
      perGrant: settings.sessionsPerGrant,
    });

    yield* Effect.addFinalizer(() => sessions.closeAll);

    const limited = windowLimiter(settings.rateLimitPerMinute);

    const consentLimited = windowLimiter(settings.consentAttemptsPerMinute);

    const fork = Effect.runForkWith(yield* Effect.context());

    const guarded = (
      route: string,
      res: Response,
      program: Effect.Effect<void>
    ) =>
      program.pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.event({
              event: "http",
              outcome: `error:${Cause.hasInterruptsOnly(cause) ? "Interrupted" : "Defect"}`,
              route,
            });

            if (!res.headersSent) {
              rpcError(res, 500, -32_603, "Internal error");
            }
          })
        )
      );

    const app = express();

    app.disable("x-powered-by");

    app.set("trust proxy", "loopback");

    app.use(
      hostHeaderValidation([publicUrl.hostname, ...(config.allowedHosts ?? [])])
    );

    const allowedOrigins = new Set([
      publicUrl.origin,
      ...(config.allowedOrigins ?? []),
    ]);

    const originGuard = (req: Request, res: Response, next: NextFunction) => {
      const origin = req.get("origin");

      if (origin !== undefined && !allowedOrigins.has(origin)) {
        log.event({
          event: "http",
          outcome: "refused:Origin",
          route: req.path,
        });

        rpcError(res, 403, -32_000, "Origin not allowed");

        return;
      }

      next();
    };

    app.use(
      mcpAuthRouter({
        issuerUrl: publicUrl,
        provider: oauth.provider,
        resourceName: "Rat King mail",
        resourceServerUrl: resourceUrl,
        scopesSupported: [FULL_SCOPE],
        tokenOptions: {
          rateLimit: {
            keyGenerator: (request: Request) => {
              const clientId = clientIdOf(request.body);

              return clientId === PROBE_CLIENT_ID
                ? "probe"
                : callerKey(request, `client:${clientId}`);
            },
            max: settings.tokenRequestsPer15Minutes,
            windowMs: 15 * 60 * 1000,
          },
        },
      })
    );

    const consentAnswer = (req: Request, res: Response) =>
      Effect.gen(function* answer() {
        const form = Schema.decodeUnknownOption(ConsentForm)(req.body);

        const request = Option.match(form, {
          onNone: () => "",
          onSome: (value) => value.request,
        });

        const retry = consentLimited.check(
          callerKey(req, `client:${oauth.clientOf(request) ?? "unknown"}`)
        );

        if (retry > 0) {
          log.event({ event: "consent", outcome: "refused:RateLimited" });

          res.set("Retry-After", String(retry));

          page(
            res,
            429,
            messagePage(
              "Too many attempts",
              "Too many approval attempts from here. Wait a minute and try again."
            )
          );

          return;
        }

        const result = yield* Effect.promise(() =>
          oauth.consent({
            code: Option.match(form, {
              onNone: () => "",
              onSome: (value) => value.code,
            }),
            request,
          })
        );

        if (result.kind === "approved") {
          page(res, 200, result.page);

          return;
        }

        if (result.kind === "expired") {
          page(
            res,
            400,
            messagePage(
              "Request expired",
              "This approval request expired. Start the connection again from your client."
            )
          );

          return;
        }

        if (result.kind === "voided") {
          page(
            res,
            400,
            messagePage(
              "Request voided",
              "Too many wrong codes. This approval request is void; start the connection again from your client and ask the desk for a new code."
            )
          );

          return;
        }

        page(
          res,
          200,
          consentPage({
            clientId: result.clientId,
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
      originGuard,
      express.urlencoded({ extended: false, limit: "4kb" }),
      (req: Request, res: Response) => {
        fork(guarded("consent", res, consentAnswer(req, res)));
      }
    );

    const bearer = requireBearerAuth({
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
      verifier: oauth.provider,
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

      const retry = limited.check(key);

      if (retry > 0) {
        log.event({
          client: req.auth === undefined ? null : idRef(req.auth.clientId),
          event: "limit",
          grant: idRef(key),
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

        const parsed = Option.getOrNull(
          Schema.decodeUnknownOption(Schema.Json)(req.body)
        );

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
            sessions.serve(session, req, res, parsed)
          );

          return;
        }

        if (req.method !== "POST" || !isInitializeRequest(req.body)) {
          rpcError(res, 400, -32_000, "Initialize first; no session id given");

          return;
        }

        const opened = yield* Effect.promise(() => sessions.open(caller));

        yield* Effect.promise(() => opened.handle(req, res, parsed));
      });

    app.all("/mcp", originGuard, audit, bearer, rate, body, (req, res) => {
      fork(guarded("mcp", res, mcpAnswer(req, res)));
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

    yield* Effect.gen(function* housekeeping() {
      yield* Effect.promise(() => sessions.sweep());

      const pruned = yield* grants.prune;

      oauth.prune();

      limited.prune();

      consentLimited.prune();

      if (
        pruned.clients + pruned.consent + pruned.grants + pruned.tombstones >
        0
      ) {
        log.event({
          clients: pruned.clients,
          consent: pruned.consent,
          event: "prune",
          grants: pruned.grants,
          tombstones: pruned.tombstones,
        });
      }
    }).pipe(Effect.repeat(Schedule.spaced("60 seconds")), Effect.forkScoped);

    const observed =
      config.tailscale === undefined
        ? { exposure: "unchecked", paths: [] }
        : yield* readExposure(config.tailscale, publicUrl);

    log.event({
      configuredExposure: config.exposure,
      event: "listen",
      exposure: observed.exposure,
      identity: options.identity,
      port,
      resource: resourceUrl.href,
      servePaths: observed.paths,
    });

    if (observed.exposure === "public" && config.exposure !== "public") {
      log.event({
        event: "exposure",
        outcome: "mismatch:FunnelOpenButConfigSaysTailnet",
      });
    }

    return {
      grants,
      oauth,
      port,
      publicUrl,
      resourceUrl,
      sessions,
    };
  }
);
