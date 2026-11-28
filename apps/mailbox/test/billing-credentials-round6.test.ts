import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Redacted,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { billingCredentials } from "../../../stacks/nest/billing-command.ts";

const signer = "rat_king_script_billing-alerts_identity";

const credentials = (env: Record<string, string>) =>
  billingCredentials().pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
  );

const mounted = (token: string) =>
  Effect.gen(function* mountedCredential() {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${dir}/fixture-pull`, token, { mode: 0o600 });

    return yield* credentials({
      CREDENTIALS_DIRECTORY: dir,
      RAT_KING_BILLING_PULL_SLOT: "fixture-pull",
      RAT_KING_SECRET_SOURCE: "systemd",
    }).pipe(Effect.result);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.prop(
  "legacy credentials still use the default billing signer when no override is present",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* defaultSigner() {
      const result = yield* credentials({
        BILLING_PULL_CREDENTIAL: `fixture-${n}`,
      }).pipe(Effect.provide(NodeServices.layer));

      expect(result.identity).toBe(signer);
    })
);

it.effect.prop(
  "legacy mode cannot treat an identity override as a substitute for the pull credential",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* requireToken() {
      expect(
        yield* credentials({ RAT_KING_BILLING_IDENTITY: `fixture-${n}` }).pipe(
          Effect.provide(NodeServices.layer),
          Effect.isFailure
        )
      ).toBe(true);
    })
);

it.effect.prop(
  "an unknown secret source cannot downgrade to a valid legacy bearer",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* invalidSource() {
      expect(
        yield* credentials({
          BILLING_PULL_CREDENTIAL: `fixture-${n}`,
          RAT_KING_SECRET_SOURCE: `unsupported-${n}`,
        }).pipe(Effect.provide(NodeServices.layer), Effect.flip)
      ).toMatchObject({ operation: "secret-source" });
    })
);

it.effect.prop(
  "systemd accepts bearer alphabet characters and trailing padding byte for byte",
  [Schema.Int, Schema.Literals(["", "=", "=="])],
  ([n, padding]) =>
    Effect.gen(function* bearerAlphabet() {
      const raw = `fixture-${n}._~+/${padding}`;
      const result = yield* mounted(`${raw}\n`);

      expect(
        Result.isSuccess(result) && Redacted.value(result.success.token)
      ).toBe(raw);
    })
);

it.effect.prop(
  "systemd refuses characters that cannot be part of a single bearer token",
  [Schema.Int, Schema.Literals([" ", "\t", "\n", "=middle", ":", "é"])],
  ([n, middle]) =>
    Effect.gen(function* invalidBearer() {
      const result = yield* mounted(`fixture-${n}${middle}suffix\n`);
      expect(Result.isFailure(result) ? result.failure : result).toMatchObject({
        operation: "invalid-pull-credential",
      });
    })
);
