import { Clock, DateTime, Effect, FileSystem, Option } from "effect";

import type { HostedConfig } from "./config.ts";
import { checkPublicUrl } from "./config.ts";
import {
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

export const consentCode = Effect.fn("RatkingMcp.consentCode")(
  function* consentCode(
    config: HostedConfig,
    identity: string,
    minutes: number
  ) {
    const state = yield* store(config.stateDirectory);

    return yield* state.mintConsentCode(identity, minutes * 60);
  }
);

export const probeGrant = Effect.fn("RatkingMcp.probeGrant")(
  function* probeGrant(
    config: HostedConfig,
    identity: string,
    days: number,
    tokenFile: string
  ) {
    const fs = yield* FileSystem.FileSystem;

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

    yield* fs
      .writeFileString(tokenFile, `${refreshToken}\n`, {
        flag: "wx",
        mode: 0o600,
      })
      .pipe(
        Effect.mapError(() =>
          adminRefused(
            "Cannot create the token file. It must not exist yet, and its directory must be writable."
          )
        )
      );

    yield* state.writeJson(state.files.grant(grantId), record);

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
