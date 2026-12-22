/* oxlint-disable eslint/max-classes-per-file -- Effect service and Schema contracts share their owning port. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Settings } from "./config.ts";
import { scriptSecretName, secretName } from "./name.ts";
import { runCommand } from "./process.ts";
import {
  CredentialSlot,
  secretSource,
  systemdCredential,
} from "./systemd-credentials.ts";

export class SecretError extends Schema.TaggedError<SecretError>()(
  "SecretError",
  { reason: Schema.String }
) {}

export class SecretStore extends Context.Service<
  SecretStore,
  {
    readonly exists: (name: string) => Effect.Effect<boolean, SecretError>;
    readonly firstExisting?: (
      names: readonly string[]
    ) => Effect.Effect<string | undefined, SecretError>;
    readonly lease: (
      name: string
    ) => Effect.Effect<Redacted.Redacted, SecretError>;
    readonly add: (
      name: string,
      value: Redacted.Redacted
    ) => Effect.Effect<void, SecretError>;
  }
>()("pi-ratking/SecretStore") {}

export const locateIdentitySecret = Effect.fn("RatKing.locateIdentitySecret")(
  function* locateIdentitySecret(name: string) {
    const store = yield* SecretStore;
    const fleet = secretName(name);

    const script = scriptSecretName(name);

    if (
      Object.hasOwn(store, "firstExisting") &&
      store.firstExisting !== undefined
    ) {
      const selected = yield* store.firstExisting([fleet, script]);

      return { held: selected !== undefined, secret: selected ?? fleet };
    }

    if (yield* store.exists(fleet)) {
      return { held: true, secret: fleet };
    }

    return (yield* store.exists(script))
      ? { held: true, secret: script }
      : { held: false, secret: fleet };
  }
);

const Listing = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    secrets: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
});

const systemdLease = (name: string) =>
  systemdCredential(name).pipe(
    Effect.mapError(({ reason }) => new SecretError({ reason }))
  );

const systemdStore = SecretStore.of({
  add: () =>
    Effect.fail(
      new SecretError({ reason: "Systemd credentials are read only" })
    ),
  exists: (name) => {
    if (!Schema.is(CredentialSlot)(name)) {
      return Effect.succeed(false);
    }

    return systemdCredential(name).pipe(
      Effect.as(true),
      Effect.catchIf(
        ({ kind }) => kind === "absent",
        () => Effect.succeed(false)
      ),
      Effect.mapError(({ reason }) => new SecretError({ reason }))
    );
  },
  lease: systemdLease,
});

export const secretStoreLayer = Layer.effect(
  SecretStore,
  Effect.gen(function* makeSecretStore() {
    const source = yield* secretSource.pipe(Effect.orElseSucceed(() => null));

    if (source === "systemd") {
      return systemdStore;
    }

    if (source === null) {
      const refuse = () =>
        Effect.fail(new SecretError({ reason: "Invalid secret source" }));

      return SecretStore.of({ add: refuse, exists: refuse, lease: refuse });
    }

    const settings = yield* Settings;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const run = (reason: string, args: readonly string[], input?: string) =>
      runCommand(
        [settings.secretsCommand, "--no-update-check", ...args],
        input === undefined ? undefined : new TextEncoder().encode(input)
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          (failure) =>
            new SecretError({ reason: `${reason}: ${failure.reason}` })
        ),
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(new SecretError({ reason }))
        )
      );

    const firstExisting = Effect.fn("SecretStore.firstExisting")(
      function* firstExisting(names: readonly string[]) {
        const listing = yield* Schema.decodeEffect(
          Schema.fromJsonString(Listing)
        )(yield* run("Cannot list the secret store", ["list"])).pipe(
          Effect.mapError(
            () =>
              new SecretError({ reason: "Cannot read the secret store list" })
          )
        );

        return names.find((name) =>
          listing.result.secrets.some((secret) => secret.name === name)
        );
      }
    );

    return SecretStore.of({
      add: Effect.fn("SecretStore.add")(function* add(name, value) {
        yield* run(
          "Secret store refused the new identity",
          ["add", name],
          Redacted.value(value)
        );
      }),
      exists: Effect.fn("SecretStore.exists")(function* exists(name) {
        return (yield* firstExisting([name])) !== undefined;
      }),
      firstExisting,
      lease: Effect.fn("SecretStore.lease")(function* lease(name) {
        return Redacted.make(
          yield* run("Secret store refused the identity lease", [
            "lease",
            name,
            "--ttl",
            "1m",
            "--client-id",
            "pi-ratking",
          ])
        );
      }),
    });
  })
);
