/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- The grant service and its Schema contracts share their owning port. */
// @effect-diagnostics nodeBuiltinImport:off -- Token minting needs the OS CSPRNG, HMAC and constant-time comparison.
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
  Semaphore,
} from "effect";

import { ACCESS_FIELD, REFRESH_FIELD } from "./wire.ts";

export const FULL_SCOPE = "ratking";

export const PROBE_SCOPE = "probe";

export const PROBE_CLIENT_ID = "ratking-probe";

const Scope = Schema.Literals([FULL_SCOPE, PROBE_SCOPE]);

export type GrantScope = typeof Scope.Type;

export const GrantRecord = Schema.Struct({
  clientId: Schema.String,
  grantId: Schema.String,
  identity: Schema.String,
  issuedAt: Schema.Finite,
  previousHashes: Schema.optionalKey(Schema.Array(Schema.String)),
  refreshExpiresAt: Schema.Finite,
  refreshHash: Schema.String,
  resource: Schema.String,
  rotatedAt: Schema.optionalKey(Schema.Finite),
  scope: Scope,
});

export type GrantRecord = typeof GrantRecord.Type;

export const ClientRecord = Schema.Struct({
  client_id: Schema.String,
  client_id_issued_at: Schema.optional(Schema.Finite),
  client_name: Schema.optional(Schema.String),
  grant_types: Schema.optional(Schema.Array(Schema.String)),
  redirect_uris: Schema.Array(Schema.String),
  response_types: Schema.optional(Schema.Array(Schema.String)),
  scope: Schema.optional(Schema.String),
  token_endpoint_auth_method: Schema.optional(Schema.String),
});

export type ClientRecord = typeof ClientRecord.Type;

const ConsentRecord = Schema.Struct({
  expiresAt: Schema.Finite,
  identity: Schema.String,
});

const AccessPayload = Schema.Struct({
  c: Schema.String,
  e: Schema.Finite,
  g: Schema.String,
  i: Schema.String,
  r: Schema.String,
  s: Scope,
});

export const RefusalCode = Schema.Literals([
  "access_denied",
  "invalid_client",
  "invalid_client_metadata",
  "invalid_grant",
  "invalid_request",
  "invalid_target",
  "server_error",
  "unverified",
]);

export class GrantRefused extends Schema.TaggedError<GrantRefused>()(
  "GrantRefused",
  { code: RefusalCode, reason: Schema.String }
) {}

const refuse = (code: typeof RefusalCode.Type, reason: string) =>
  new GrantRefused({ code, reason });

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

export const randomToken = (size = 32) => encode(randomBytes(size));

export const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const idRef = (id: string) => sha256(id).slice(0, 12);

const sameText = (left: string, right: string) => {
  const a = Buffer.from(left);

  const b = Buffer.from(right);

  return a.length === b.length && timingSafeEqual(a, b);
};

export interface Tokens {
  readonly [ACCESS_FIELD]: string;
  readonly expires_in: number;
  readonly [REFRESH_FIELD]: string;
  readonly scope: string;
  readonly token_type: "Bearer";
}

export interface Verified {
  readonly clientId: string;
  readonly expiresAt: number;
  readonly grantId: string;
  readonly identity: string;
  readonly resource: string;
  readonly scope: GrantScope;
}

interface PendingCode {
  readonly challenge: string;
  readonly clientId: string;
  readonly expiresAt: number;
  readonly identity: string;
  readonly redirectUri: string;
  readonly resource: string;
}

export interface GrantOptions {
  readonly accessTokenSeconds: number;
  readonly identity: string;
  readonly preregistered: readonly ClientRecord[];
  readonly redirectUriAllowlist: readonly string[];
  readonly refreshTokenSeconds: number;
  readonly resource: string;
  readonly signingKey: Redacted.Redacted;
  readonly stateDirectory: string;
}

const CODE_SECONDS = 60;

export const REFRESH_GRACE_SECONDS = 60;

const PREVIOUS_HASH_LIMIT = 16;

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const probeClient: ClientRecord = {
  client_id: PROBE_CLIENT_ID,
  client_name: "Rat King MCP health probe",
  grant_types: [REFRESH_FIELD],
  redirect_uris: [],
  token_endpoint_auth_method: "none",
};

const layout = (path: Path.Path, root: string) => ({
  client: (id: string) => path.join(root, "clients", `${sha256(id)}.json`),
  consent: (code: string) =>
    path.join(root, "consent", `${sha256(code.trim().toUpperCase())}.json`),
  consentDirectory: path.join(root, "consent"),
  directories: ["clients", "consent", "grants", "revoked"].map((name) =>
    path.join(root, name)
  ),
  grant: (id: string) => path.join(root, "grants", `${id}.json`),
  grantsDirectory: path.join(root, "grants"),
  revoked: (id: string) => path.join(root, "revoked", id),
});

const GRANT_ID = /^[A-Za-z0-9_-]{16,64}$/u;

const failed = (reason: string) => () => refuse("server_error", reason);

export const store = Effect.fn("RatkingMcp.grantStore")(function* store(
  root: string
) {
  const fs = yield* FileSystem.FileSystem;

  const path = yield* Path.Path;

  const files = layout(path, root);

  yield* Effect.forEach(
    [root, ...files.directories],
    (directory) =>
      fs
        .makeDirectory(directory, { mode: 0o700, recursive: true })
        .pipe(Effect.andThen(fs.chmod(directory, 0o700))),
    { discard: true }
  ).pipe(Effect.mapError(failed("Cannot prepare the grant state directory")));

  const writeJson = (file: string, value: Schema.Json | ClientRecord) => {
    const temporary = `${file}.${randomToken(6)}.tmp`;

    return fs
      .writeFileString(temporary, JSON.stringify(value), { mode: 0o600 })
      .pipe(
        Effect.andThen(fs.rename(temporary, file)),
        Effect.mapError(failed("Cannot write grant state"))
      );
  };

  const readJson = <A>(schema: Schema.Codec<A, unknown>, file: string) =>
    fs.exists(file).pipe(
      Effect.flatMap((exists) =>
        exists
          ? fs
              .readFileString(file)
              .pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
                ),
                Effect.map(Option.some)
              )
          : Effect.succeed(Option.none<A>())
      ),
      Effect.mapError(failed("Cannot read grant state"))
    );

  const remove = (file: string) =>
    fs
      .remove(file, { force: true })
      .pipe(Effect.mapError(failed("Cannot remove grant state")));

  const grant = (grantId: string) =>
    GRANT_ID.test(grantId)
      ? Effect.all([
          readJson(GrantRecord, files.grant(grantId)),
          fs
            .exists(files.revoked(grantId))
            .pipe(Effect.mapError(failed("Cannot read grant state"))),
        ]).pipe(
          Effect.map(([found, revoked]) => (revoked ? Option.none() : found))
        )
      : Effect.succeed(Option.none<GrantRecord>());

  const revokeGrant = (grantId: string) =>
    GRANT_ID.test(grantId)
      ? Clock.currentTimeMillis.pipe(
          Effect.flatMap((revokedAt) =>
            writeJson(files.revoked(grantId), { revokedAt })
          ),
          Effect.andThen(remove(files.grant(grantId)))
        )
      : Effect.fail(refuse("invalid_request", "Not a grant id"));

  const grants = fs.readDirectory(files.grantsDirectory).pipe(
    Effect.mapError(failed("Cannot list grants")),
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => name.endsWith(".json")),
        (name) => grant(name.slice(0, -".json".length))
      )
    ),
    Effect.map((found) => found.flatMap(Option.toArray))
  );

  const mintConsentCode = Effect.fn("RatkingMcp.mintConsentCode")(
    function* mintConsentCode(identity: string, seconds: number) {
      const now = yield* Clock.currentTimeMillis;

      const code = [...randomBytes(12)]
        .map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length])
        .join("");

      yield* writeJson(files.consent(code), {
        expiresAt: now + seconds * 1000,
        identity,
      });

      return code;
    }
  );

  const claim = (file: string) => {
    const claimed = `${file}.${randomToken(6)}.claimed`;

    return fs.rename(file, claimed).pipe(
      Effect.as(Option.some(claimed)),
      Effect.orElseSucceed(() => Option.none<string>())
    );
  };

  return {
    claim,
    files,
    grant,
    grants,
    mintConsentCode,
    readJson,
    remove,
    revokeGrant,
    writeJson,
  };
});

export type GrantStore = Effect.Success<ReturnType<typeof store>>;

const makeGrants = Effect.fn("RatkingMcp.makeGrants")(function* makeGrants(
  options: GrantOptions
) {
  const state = yield* store(options.stateDirectory);

  const codes = new Map<string, PendingCode>();

  const rotation = yield* Semaphore.make(1);

  const signature = (payload: string) =>
    createHmac("sha256", Redacted.value(options.signingKey))
      .update(payload)
      .digest("base64url");

  const allowedRedirect = (uri: string) =>
    options.redirectUriAllowlist.includes(uri);

  const getClient = (clientId: string) =>
    Effect.gen(function* findClient() {
      if (clientId === PROBE_CLIENT_ID) {
        return Option.some(probeClient);
      }

      const configured = options.preregistered.find(
        (client) => client.client_id === clientId
      );

      return configured === undefined
        ? yield* state.readJson(ClientRecord, state.files.client(clientId))
        : Option.some(configured);
    });

  const registerClient = Effect.fn("RatkingMcp.registerClient")(
    function* registerClient(client: ClientRecord) {
      const refused = client.redirect_uris.filter(
        (uri) => !allowedRedirect(uri)
      );

      if (client.redirect_uris.length === 0 || refused.length > 0) {
        return yield* refuse(
          "invalid_client_metadata",
          `Redirect URI not on this server's allowlist: ${refused.join(" ") || "none given"}`
        );
      }

      if (
        client.client_id === PROBE_CLIENT_ID ||
        options.preregistered.some(
          (known) => known.client_id === client.client_id
        )
      ) {
        return yield* refuse("invalid_client_metadata", "Reserved client id");
      }

      if (client.token_endpoint_auth_method !== "none") {
        return yield* refuse(
          "invalid_client_metadata",
          "Only public clients using PKCE may register; set token_endpoint_auth_method to none"
        );
      }

      yield* state.writeJson(state.files.client(client.client_id), client);

      return client;
    }
  );

  const consentRefused = refuse(
    "access_denied",
    "That code is wrong, used or expired."
  );

  const liveConsent = (record: Option.Option<typeof ConsentRecord.Type>) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Option.isNone(record) ||
        record.value.expiresAt < now ||
        record.value.identity !== options.identity
          ? Effect.fail(consentRefused)
          : Effect.succeed(record.value.identity)
      )
    );

  const checkConsentCode = (code: string) =>
    state
      .readJson(ConsentRecord, state.files.consent(code))
      .pipe(Effect.flatMap(liveConsent));

  const redeemConsentCode = Effect.fn("RatkingMcp.redeemConsentCode")(
    function* redeemConsentCode(code: string) {
      const claimed = yield* state.claim(state.files.consent(code));

      if (Option.isNone(claimed)) {
        return yield* consentRefused;
      }

      const found = yield* state.readJson(ConsentRecord, claimed.value);

      yield* state.remove(claimed.value);

      return yield* liveConsent(found);
    }
  );

  const prune = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      for (const [code, found] of codes) {
        if (found.expiresAt < now) {
          codes.delete(code);
        }
      }

      return codes.size;
    })
  );

  const issueCode = Effect.fn("RatkingMcp.issueCode")(function* issueCode(
    pending: Omit<PendingCode, "expiresAt">
  ) {
    const now = yield* Clock.currentTimeMillis;

    const code = randomToken();

    codes.set(code, { ...pending, expiresAt: now + CODE_SECONDS * 1000 });

    return code;
  });

  const discardCode = (code: string) =>
    Effect.sync(() => {
      codes.delete(code);
    });

  const pendingCode = (clientId: string, code: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const found = codes.get(code);

        return found === undefined ||
          found.clientId !== clientId ||
          found.expiresAt < now
          ? Effect.fail(
              refuse(
                "invalid_grant",
                "Unknown, expired or foreign authorization code"
              )
            )
          : Effect.succeed(found);
      })
    );

  const tokensFor = Effect.fn("RatkingMcp.tokensFor")(function* tokensFor(
    record: GrantRecord,
    refreshToken: string
  ) {
    const now = yield* Clock.currentTimeMillis;

    const expiresAt = Math.floor(now / 1000) + options.accessTokenSeconds;

    const payload = encode(
      new TextEncoder().encode(
        JSON.stringify({
          c: record.clientId,
          e: expiresAt,
          g: record.grantId,
          i: record.identity,
          r: record.resource,
          s: record.scope,
        })
      )
    );

    const tokens: Tokens = {
      [ACCESS_FIELD]: `rkat.${payload}.${signature(payload)}`,
      expires_in: options.accessTokenSeconds,
      [REFRESH_FIELD]: refreshToken,
      scope: record.scope,
      token_type: "Bearer",
    };

    return tokens;
  });

  const createGrant = Effect.fn("RatkingMcp.createGrant")(
    function* createGrant(input: {
      readonly clientId: string;
      readonly identity: string;
      readonly resource: string;
      readonly scope: GrantScope;
      readonly refreshTokenSeconds?: number;
    }) {
      const now = yield* Clock.currentTimeMillis;

      const grantId = randomToken(18);

      const refreshToken = `rkrt.${grantId}.${randomToken()}`;

      const record: GrantRecord = {
        clientId: input.clientId,
        grantId,
        identity: input.identity,
        issuedAt: now,
        refreshExpiresAt:
          now +
          (input.refreshTokenSeconds ?? options.refreshTokenSeconds) * 1000,
        refreshHash: sha256(refreshToken),
        resource: input.resource,
        scope: input.scope,
      };

      yield* state.writeJson(state.files.grant(grantId), record);

      return { record, tokens: yield* tokensFor(record, refreshToken) };
    }
  );

  const checkResource = (resource: string | undefined) =>
    resource === undefined || resource === options.resource
      ? Effect.void
      : Effect.fail(
          refuse("invalid_target", "Tokens here are only for this server")
        );

  const exchangeCode = Effect.fn("RatkingMcp.exchangeCode")(
    function* exchangeCode(input: {
      readonly clientId: string;
      readonly code: string;
      readonly redirectUri: string | undefined;
      readonly resource: string | undefined;
    }) {
      const found = yield* pendingCode(input.clientId, input.code);

      codes.delete(input.code);

      if (
        input.redirectUri !== undefined &&
        input.redirectUri !== found.redirectUri
      ) {
        return yield* refuse(
          "invalid_grant",
          "redirect_uri differs from the authorization request"
        );
      }

      yield* checkResource(input.resource);

      const created = yield* createGrant({
        clientId: found.clientId,
        identity: found.identity,
        resource: found.resource,
        scope: FULL_SCOPE,
      });

      return created.tokens;
    }
  );

  const rotatedFrom = (grantId: string, token: string) =>
    `rkrt.${grantId}.${signature(`rotate:${token}`)}`;

  const classify = (record: GrantRecord, token: string, now: number) => {
    const presented = sha256(token);

    if (sameText(presented, record.refreshHash)) {
      return "current" as const;
    }

    const previous = record.previousHashes ?? [];

    const [latest] = previous;

    if (
      latest !== undefined &&
      sameText(presented, latest) &&
      record.rotatedAt !== undefined &&
      now - record.rotatedAt <= REFRESH_GRACE_SECONDS * 1000 &&
      sameText(sha256(rotatedFrom(record.grantId, token)), record.refreshHash)
    ) {
      return "grace" as const;
    }

    return previous.some((hash) => sameText(presented, hash))
      ? ("replayed" as const)
      : ("unknown" as const);
  };

  const rotate = Effect.fn("RatkingMcp.rotate")(function* rotate(input: {
    readonly clientId: string;
    readonly refreshToken: string;
    readonly resource: string | undefined;
  }) {
    const now = yield* Clock.currentTimeMillis;

    const [kind, grantId] = input.refreshToken.split(".");

    if (kind !== "rkrt" || grantId === undefined) {
      return yield* refuse("invalid_grant", "Not a refresh token");
    }

    const found = yield* state.grant(grantId);

    if (Option.isNone(found)) {
      return yield* refuse("invalid_grant", "Grant revoked or unknown");
    }

    const record = found.value;

    if (record.clientId !== input.clientId) {
      return yield* refuse(
        "invalid_grant",
        "Refresh token is another client's"
      );
    }

    const presented = classify(record, input.refreshToken, now);

    if (presented === "replayed") {
      yield* state.revokeGrant(grantId);

      return yield* refuse(
        "invalid_grant",
        "Refresh token reused; the grant is revoked"
      );
    }

    if (presented === "unknown") {
      return yield* refuse("invalid_grant", "Unknown refresh token");
    }

    if (record.refreshExpiresAt < now) {
      return yield* refuse("invalid_grant", "Refresh token expired");
    }

    if (record.identity !== options.identity) {
      return yield* refuse("invalid_grant", "Grant is for another identity");
    }

    yield* checkResource(input.resource);

    if (record.scope === PROBE_SCOPE) {
      return yield* tokensFor(record, input.refreshToken);
    }

    const rotated = rotatedFrom(grantId, input.refreshToken);

    if (presented === "grace") {
      return yield* tokensFor(record, rotated);
    }

    const next: GrantRecord = {
      ...record,
      previousHashes: [
        record.refreshHash,
        ...(record.previousHashes ?? []),
      ].slice(0, PREVIOUS_HASH_LIMIT),
      refreshHash: sha256(rotated),
      rotatedAt: now,
    };

    yield* state.writeJson(state.files.grant(grantId), next);

    return yield* tokensFor(next, rotated);
  });

  const refresh = (input: {
    readonly clientId: string;
    readonly refreshToken: string;
    readonly resource: string | undefined;
  }) => rotation.withPermits(1)(rotate(input));

  const verify = Effect.fn("RatkingMcp.verify")(function* verify(
    token: string
  ) {
    const now = yield* Clock.currentTimeMillis;

    const [kind, payload, mac] = token.split(".");

    if (
      kind !== "rkat" ||
      payload === undefined ||
      mac === undefined ||
      !sameText(mac, signature(payload))
    ) {
      return yield* refuse("unverified", "Unknown access token");
    }

    const claims = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(AccessPayload)
    )(Buffer.from(payload, "base64url").toString("utf-8")).pipe(
      Effect.mapError(() => refuse("unverified", "Malformed access token"))
    );

    if (claims.e * 1000 <= now) {
      return yield* refuse("unverified", "Access token expired");
    }

    if (claims.i !== options.identity) {
      return yield* refuse("unverified", "Token is for another identity");
    }

    if (claims.r !== options.resource) {
      return yield* refuse("unverified", "Token is for another resource");
    }

    const live = yield* state.grant(claims.g);

    if (Option.isNone(live) || live.value.identity !== claims.i) {
      return yield* refuse("unverified", "Grant revoked");
    }

    const verified: Verified = {
      clientId: claims.c,
      expiresAt: claims.e,
      grantId: claims.g,
      identity: claims.i,
      resource: claims.r,
      scope: claims.s,
    };

    return verified;
  });

  const revokeRefresh = Effect.fn("RatkingMcp.revokeRefresh")(
    function* revokeRefresh(clientId: string, token: string) {
      const now = yield* Clock.currentTimeMillis;

      const grantId = token.split(".")[1] ?? "";

      const found = yield* state.grant(grantId);

      if (
        Option.isSome(found) &&
        found.value.clientId === clientId &&
        classify(found.value, token, now) !== "unknown"
      ) {
        yield* state.revokeGrant(grantId);

        return true;
      }

      return false;
    }
  );

  const revokeToken = Effect.fn("RatkingMcp.revokeToken")(function* revokeToken(
    clientId: string,
    token: string
  ) {
    if (token.startsWith("rkrt.")) {
      return yield* rotation.withPermits(1)(revokeRefresh(clientId, token));
    }

    const verified = yield* verify(token).pipe(Effect.option);

    if (Option.isNone(verified) || verified.value.clientId !== clientId) {
      return false;
    }

    yield* state.revokeGrant(verified.value.grantId);

    return true;
  });

  return {
    allowedRedirect,
    checkConsentCode,
    createGrant,
    discardCode,
    exchangeCode,
    getClient,
    identity: options.identity,
    issueCode,
    pendingCode,
    prune,
    redeemConsentCode,
    refresh,
    registerClient,
    resource: options.resource,
    revokeToken,
    state,
    verify,
  };
});

export type GrantsService = Effect.Success<ReturnType<typeof makeGrants>>;

export class Grants extends Context.Service<
  Grants,
  Effect.Success<ReturnType<typeof makeGrants>>
>()("ratking-mcp/Grants") {}

export const grantsLayer = (options: GrantOptions) =>
  Layer.effect(Grants, makeGrants(options));
