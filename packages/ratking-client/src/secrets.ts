/* oxlint-disable eslint/max-classes-per-file -- Effect service and Schema contracts share their owning port. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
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

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ message: Schema.String }),
      ok: Schema.Literal(false),
    })
  )
);

const leaseFailure = (stderr: string, stdout: string) => {
  const failure = Option.orElse(decodeFailure(stderr), () =>
    decodeFailure(stdout)
  );

  if (Option.isNone(failure)) {
    return "unknown";
  }

  const { message } = failure.value.error;

  if (
    /^failed to acquire lease: daemon unresponsive \(timeout after \d+s\)$/u.test(
      message
    )
  ) {
    return "timed out";
  }

  if (
    message === "Failed to connect to daemon" ||
    message === "failed to acquire lease: failed to read response: EOF"
  ) {
    return "store not answering";
  }

  if (message.endsWith(": secret not found")) {
    return "no such key";
  }

  return /\b(?:denied|unauthorized|forbidden)\b/iu.test(message)
    ? "denied"
    : "unknown";
};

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
        let attempts = 0;

        return yield* Effect.gen(function* acquireLease() {
          const first = attempts === 0;
          attempts += 1;

          const result = yield* runCommand(
            [
              settings.secretsCommand,
              "--no-update-check",
              "lease",
              name,
              "--ttl",
              "1m",
              "--client-id",
              "pi-ratking",
              ...(first ? [] : ["--timeout", "1"]),
            ],
            undefined,
            {
              captureStderrTail: true,
              forceKillAfterMs: 100,
              timeoutMs: first ? 10_500 : 1500,
            }
          ).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              spawner
            ),
            Effect.mapError((error) => ({
              code: undefined,
              kind:
                error.reason === "Command timed out"
                  ? "timed out"
                  : "command failed",
            }))
          );

          if (result.code === 0) {
            return Redacted.make(result.stdout);
          }

          return yield* Effect.fail({
            code: result.code,
            kind: leaseFailure(result.stderrTail ?? "", result.stdout),
          });
        }).pipe(
          Effect.retry({
            schedule: Schedule.spaced("100 millis"),
            times: 2,
            while: ({ kind }) =>
              kind === "timed out" || kind === "store not answering",
          }),
          Effect.mapError(
            ({ code, kind }) =>
              new SecretError({
                reason: `Secret store refused the identity lease: ${kind} (${code === undefined ? "no exit code" : `exit ${code}`})`,
              })
          )
        );
      }),
    });
  })
);
