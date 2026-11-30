import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
/* oxlint-disable typescript/promise-function-async -- The official MCP SDK client and fetch are the Promise boundary under test. */
// @effect-diagnostics asyncFunction:off globalFetch:off globalFetchInEffect:off -- The official MCP SDK client and fetch are the Promise boundary under test.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Notification } from "@modelcontextprotocol/sdk/types.js";
import { Directory } from "@rat-king/ratking-client/directory";
import { Effect, FileSystem, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import type { Mail } from "../../ratking-cli/test/fixture.ts";
import {
  fakeMailbox,
  people,
  seeded,
  socketLayer,
} from "../../ratking-cli/test/fixture.ts";
import type { HostedConfig } from "../src/hosted/config.ts";
import type { GrantRefused } from "../src/hosted/grants.ts";
import { serveHosted } from "../src/hosted/main.ts";
import { bridgeTransport } from "../src/hosted/transport.ts";
import { PUBLIC_CLIENT_GRANTS } from "../src/hosted/wire.ts";

export const REDIRECT = "http://127.0.0.1:9/callback";

export const SIGNING_KEY = "test-signing-key-".repeat(3);

export const configFor = (
  stateDirectory: string,
  overrides: Partial<HostedConfig> = {}
): HostedConfig => ({
  exposure: "tailnet",
  inboxPollSeconds: 1,
  listen: { host: "127.0.0.1", port: 0 },
  redirectUriAllowlist: [REDIRECT],
  signingKeySecret: "ratking_mcp_signing_key",
  stateDirectory,
  ...overrides,
});

export const http = (url: URL | string, init?: RequestInit) =>
  Effect.promise(() => fetch(url, init));

export const bodyOf = <A>(
  schema: Schema.Codec<A, unknown>,
  response: Response
) =>
  Effect.promise(() => response.text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.orDie
  );

export const textOf = (response: Response) =>
  Effect.promise(() => response.text());

export const OAuthFailure = Schema.Struct({ error: Schema.String });

export const hosted = Effect.fn("Test.hosted")(function* hosted(
  mails: Mail[],
  overrides: Partial<HostedConfig> = {},
  mailboxDown = false
) {
  const fs = yield* FileSystem.FileSystem;

  const state = yield* fs.makeTempDirectoryScoped();

  const grantState = yield* fs.makeTempDirectoryScoped();

  const who = yield* people;

  const fake = fakeMailbox(mails);

  const lines: string[] = [];

  const mailbox = HttpClient.transform(fake.http, (effect, request) =>
    mailboxDown === true && new URL(request.url).pathname.endsWith(".list")
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          )
        )
      : effect
  );

  const wiring = harness(state, mailbox, [], {
    secrets: seeded(who),
  }).pipe(Layer.provideMerge(socketLayer));

  const started = yield* Effect.gen(function* serve() {
    yield* Directory.use((directory) =>
      directory.record("peer", who.peerDocument)
    );

    return yield* serveHosted({
      config: configFor(grantState, overrides),
      identity: "tester",
      log: {
        event: (fields) => {
          lines.push(JSON.stringify(fields));
        },
      },
      signingKey: Redacted.make(SIGNING_KEY),
    });
  }).pipe(Effect.provide(wiring));

  return {
    ...started,
    fake,
    grantState,
    lines,
    origin: started.publicUrl,
    who,
  };
});

export class MemoryProvider implements OAuthClientProvider {
  authorizationUrl: URL | undefined;

  information: OAuthClientInformationMixed | undefined;

  saved: OAuthTokens | undefined;

  verifier = "";

  readonly redirect: string;

  constructor(redirect = REDIRECT) {
    this.redirect = redirect;
  }

  get redirectUrl() {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "sdk-test-client",
      grant_types: [...PUBLIC_CLIENT_GRANTS],
      redirect_uris: [this.redirect],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  clientInformation() {
    return this.information;
  }

  saveClientInformation(information: OAuthClientInformationMixed) {
    this.information = information;
  }

  tokens() {
    return this.saved;
  }

  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }

  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }

  codeVerifier() {
    return this.verifier;
  }
}

const REQUEST_FIELD = /name="request" value="(?<request>[^"]+)"/u;

const REFRESH_TARGET = /http-equiv="refresh" content="0;url=(?<target>[^"]+)"/u;

export const requestOf = (page: string) =>
  REQUEST_FIELD.exec(page)?.groups?.request ?? "";

export const approvedLocation = (page: string) =>
  Option.map(
    Option.fromNullishOr(REFRESH_TARGET.exec(page)?.groups?.target),
    (target) => new URL(target.replaceAll("&amp;", "&"))
  );

export const approve = Effect.fn("Test.approve")(function* approve(
  authorizationUrl: URL,
  code: string
) {
  const page = yield* textOf(yield* http(authorizationUrl));

  const request = requestOf(page);

  return yield* http(new URL("/consent", authorizationUrl), {
    body: new URLSearchParams({ code, request }),
    method: "POST",
    redirect: "manual",
  });
});

export const connected = (
  resource: URL,
  provider: MemoryProvider,
  onNotification?: (notification: Notification) => void
) =>
  Effect.promise(async () => {
    const client = new Client(
      { name: "sdk-test-client", version: "1.0.0" },
      { capabilities: {} }
    );

    if (onNotification !== undefined) {
      client.fallbackNotificationHandler = async (notification) => {
        await Promise.resolve();

        onNotification(notification);
      };
    }

    await client.connect(
      bridgeTransport(
        new StreamableHTTPClientTransport(resource, { authProvider: provider })
      )
    );

    return client;
  });

export const bearerClient = (resource: URL, accessToken: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const transport = new StreamableHTTPClientTransport(resource, {
        requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      });

      const client = new Client({ name: "bearer-client", version: "1.0.0" });

      await client.connect(bridgeTransport(transport));

      return { client, transport };
    }),
    ({ client, transport }) =>
      Effect.promise(async () => {
        await transport.terminateSession().catch(() => null);

        await client.close();
      })
  ).pipe(Effect.map(({ client }) => client));

export const authorize = Effect.fn("Test.authorize")(function* authorize(
  resource: URL,
  provider: MemoryProvider,
  mint: (clientId: string) => Effect.Effect<string, GrantRefused>
) {
  const transport = new StreamableHTTPClientTransport(resource, {
    authProvider: provider,
  });

  const client = new Client({ name: "sdk-test-client", version: "1.0.0" });

  const refused = yield* Effect.tryPromise({
    catch: (cause) => cause instanceof UnauthorizedError,
    try: () => client.connect(bridgeTransport(transport)),
  }).pipe(
    Effect.flip,
    Effect.orElseSucceed(() => false)
  );

  if (!refused || provider.authorizationUrl === undefined) {
    return yield* Effect.die(
      new Error("Expected the server to demand authorization")
    );
  }

  const clientId = provider.information?.client_id ?? "";

  const consentCode = yield* mint(clientId);

  const response = yield* approve(provider.authorizationUrl, consentCode);

  const location = Option.getOrElse(
    approvedLocation(yield* textOf(response)),
    () => new URL(REDIRECT)
  );

  const code = location.searchParams.get("code");

  if (code === null) {
    return yield* Effect.die(
      new Error(`Consent did not redirect with a code (${response.status})`)
    );
  }

  yield* Effect.promise(() => transport.finishAuth(code));

  return { location: location.href };
});
