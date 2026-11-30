import { Clock, DateTime, Effect, FileSystem, Option } from "effect";

import type { HostedConfig } from "./config.ts";
import { checkPublicUrl } from "./config.ts";
import {
  ClientRecord,
  GrantRefused,
  idRef,
  PROBE_CLIENT_ID,
  PROBE_SCOPE,
  randomToken,
  sha256,
  store,
} from "./grants.ts";
import type { GrantRecord } from "./grants.ts";

export const resourceOf = (config: HostedConfig) =>
  config.publicUrl === undefined
    ? Effect.fail(
        new GrantRefused({
          code: "invalid_request",
          reason: "The hosted config needs publicUrl for operator commands",
        })
      )
    : checkPublicUrl(config.publicUrl).pipe(
        Effect.map((url) => new URL("/mcp", url).href),
        Effect.mapError(
          (failure) =>
            new GrantRefused({
              code: "invalid_request",
              reason: failure.reason,
            })
        )
      );

const adminRefused = (reason: string) =>
  new GrantRefused({ code: "invalid_request", reason });

export const requireServiceUser = Effect.fn("RatkingMcp.requireServiceUser")(
  function* requireServiceUser(config: HostedConfig, uid: number | undefined) {
    const fs = yield* FileSystem.FileSystem;

    const info = yield* fs
      .stat(config.stateDirectory)
      .pipe(
        Effect.mapError(() =>
          adminRefused(
            "The state directory does not exist. Start the service once so it creates it, then run this as the service user."
          )
        )
      );

    const owner = Option.getOrUndefined(info.uid);

    if (uid === undefined || owner === undefined || owner !== uid) {
      return yield* adminRefused(
        `Run this as the service user that owns the state directory (uid ${owner ?? "unknown"}), for example with sudo -u. Files written as anyone else break the service.`
      );
    }

    return owner;
  }
);

const writeSecretFile = (file: string, value: string) =>
  FileSystem.FileSystem.use((fs) =>
    fs.writeFileString(file, `${value}\n`, { flag: "wx", mode: 0o600 })
  ).pipe(
    Effect.mapError(() =>
      adminRefused(
        "Cannot create the output file. It must not exist yet, and its directory must be writable."
      )
    )
  );

export const knownClient = Effect.fn("RatkingMcp.knownClient")(
  function* knownClient(config: HostedConfig, clientId: string) {
    if (
      (config.preregisteredClients ?? []).some(
        (client) => client.client_id === clientId
      )
    ) {
      return clientId;
    }

    const state = yield* store(config.stateDirectory);

    const found = yield* state.readJson(
      ClientRecord,
      state.files.client(clientId)
    );

    if (Option.isNone(found)) {
      return yield* adminRefused(
        "No registered or preregistered client has that id. List them with the clients command."
      );
    }

    return clientId;
  }
);

export const consentCode = Effect.fn("RatkingMcp.consentCode")(
  function* consentCode(
    config: HostedConfig,
    input: {
      readonly clientId: string;
      readonly codeFile: string;
      readonly identity: string;
      readonly minutes: number;
    }
  ) {
    yield* knownClient(config, input.clientId);

    const state = yield* store(config.stateDirectory);

    const code = yield* state.mintConsentCode(
      input.identity,
      input.minutes * 60,
      input.clientId
    );

    yield* writeSecretFile(input.codeFile, code).pipe(
      Effect.tapError(() => state.remove(state.files.consent(code)))
    );

    return { codeFile: input.codeFile };
  }
);

export const listClients = Effect.fn("RatkingMcp.listClients")(
  function* listClients(config: HostedConfig) {
    const state = yield* store(config.stateDirectory);

    const files = yield* state.list(state.files.clientsDirectory);

    const registered = yield* Effect.all(
      files.map((file) =>
        state
          .readJson(ClientRecord, file)
          .pipe(Effect.orElseSucceed(() => Option.none()))
      )
    );

    return [
      ...(config.preregisteredClients ?? []).map((client) => ({
        clientId: client.client_id,
        clientName: client.client_name ?? null,
        clientRef: idRef(client.client_id),
        redirectUris: [...client.redirect_uris],
        registeredAt: null,
        source: "preregistered",
      })),
      ...registered
        .flatMap((found) => Option.toArray(found))
        .map((client) => ({
          clientId: client.client_id,
          clientName: client.client_name ?? null,
          clientRef: idRef(client.client_id),
          redirectUris: [...client.redirect_uris],
          registeredAt:
            client.client_id_issued_at === undefined
              ? null
              : DateTime.formatIso(
                  DateTime.makeUnsafe(client.client_id_issued_at * 1000)
                ),
          source: "dynamic",
        })),
    ];
  }
);

export const probeGrant = Effect.fn("RatkingMcp.probeGrant")(
  function* probeGrant(
    config: HostedConfig,
    identity: string,
    days: number,
    tokenFile: string
  ) {
    const state = yield* store(config.stateDirectory);

    const resource = yield* resourceOf(config);

    const now = yield* Clock.currentTimeMillis;

    const grantId = randomToken(18);

    const refreshToken = `rkrt.${grantId}.${randomToken()}`;

    const record: GrantRecord = {
      clientId: PROBE_CLIENT_ID,
      grantId,
      identity,
      issuedAt: now,
      refreshExpiresAt: now + days * 24 * 3600 * 1000,
      refreshHash: sha256(refreshToken),
      resource,
      scope: PROBE_SCOPE,
    };

    yield* state.writeJson(state.files.grant(grantId), record);

    yield* writeSecretFile(tokenFile, refreshToken).pipe(
      Effect.tapError(() => state.revokeGrant(grantId))
    );

    return { grantId, tokenFile };
  }
);

export const listGrants = Effect.fn("RatkingMcp.listGrants")(
  function* listGrants(config: HostedConfig) {
    const state = yield* store(config.stateDirectory);

    const grants = yield* state.grants;

    return grants.map((grant) => ({
      clientId: grant.clientId,
      clientRef: idRef(grant.clientId),
      grantId: grant.grantId,
      grantRef: idRef(grant.grantId),
      identity: grant.identity,
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(grant.issuedAt)),
      refreshExpiresAt: DateTime.formatIso(
        DateTime.makeUnsafe(grant.refreshExpiresAt)
      ),
      scope: grant.scope,
    }));
  }
);

export const revoke = Effect.fn("RatkingMcp.revoke")(function* revoke(
  config: HostedConfig,
  target:
    | { readonly grant: string }
    | { readonly client: string }
    | { readonly all: true }
) {
  const state = yield* store(config.stateDirectory);

  const grants = yield* state.grants;

  const chosen = grants.filter((grant) => {
    if ("all" in target) {
      return true;
    }

    return "grant" in target
      ? grant.grantId === target.grant
      : grant.clientId === target.client;
  });

  yield* Effect.forEach(chosen, (grant) => state.revokeGrant(grant.grantId), {
    discard: true,
  });

  return { revoked: chosen.map((grant) => grant.grantId) };
});
