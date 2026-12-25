import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import { Identity } from "@rat-king/mailbox-client";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  PlatformError,
  Redacted,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { Settings } from "../src/config.ts";
import { Directory } from "../src/directory.ts";
import { attachIdentity, ensureIdentity } from "../src/identity.ts";
import { Issuer, issuerLayer } from "../src/issuer.ts";
import { withLock } from "../src/lock.ts";
import { secretName } from "../src/name.ts";
import { runCommand } from "../src/process.ts";
import {
  locateIdentitySecret,
  SecretStore,
  secretStoreLayer,
} from "../src/secrets.ts";
import { id, integer } from "./client-rule-inputs.ts";

const out = (text: string) => new TextEncoder().encode(text);

const handle = (chunks: readonly Uint8Array[], code = 0, stderr = "") => {
  const stdout = Stream.fromIterable(chunks);

  return ChildProcessSpawner.makeHandle({
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(1),
    stderr: Stream.succeed(out(stderr)),
    stdin: Sink.drain,
    stdout,
    unref: Effect.succeed(Effect.void),
  });
};

const spawner = (chunks: readonly Uint8Array[], code = 0) =>
  ChildProcessSpawner.make(() => Effect.succeed(handle(chunks, code)));

it.effect.prop(
  "process stdout decodes a Unicode scalar split across multiple child chunks",
  [id, Schema.Literals(["🐀", "é", "€"])],
  ([n, rune]) =>
    Effect.gen(function* splitScalar() {
      const text = `fixture-${n}:${rune}`;
      const bytes = [...out(text)].map((byte) => Uint8Array.of(byte));

      const result = yield* runCommand(["fixture"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner(bytes)
        )
      );

      expect(result.stdout).toBe(text);
    })
);

it.effect.prop(
  "process preserves argv boundaries, including empty and whitespace arguments",
  [id, Schema.String],
  ([n, value]) =>
    Effect.gen(function* literalArgv() {
      const argv = [`fixture-${n}`, "", `arg with spaces-${n}`, value] as const;

      const fake = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Expected a single command");
          }

          expect([command.command, ...command.args]).toEqual(argv);

          return handle([]);
        })
      );

      yield* runCommand(argv).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
      );
    })
);

it.effect.prop(
  "process returns an ordinary nonzero exit and exact stdout for caller policy",
  [integer(1, 125), Schema.String],
  ([code, text]) =>
    Effect.gen(function* processExit() {
      const bytes = out(text);

      const result = yield* runCommand(["fixture"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          spawner([bytes], code)
        )
      );

      expect(result).toEqual({ code, stdout: new TextDecoder().decode(bytes) });
    })
);

const settings = Settings.of({
  askTimeoutMs: 1000,
  didTemplate: "did:web:{agent}.fixture.invalid",
  directory: "unused",
  documents: [],
  encrypt: false,
  endpoint: "https://mailbox.fixture.invalid",
  issuer: Option.none(),
  refuse: [],
  relays: [],
  reserved: {},
  secretsCommand: "fixture-secrets",
  serviceDid: "did:web:mailbox.fixture.invalid",
  state: "unused",
});

const storeUsing = (
  command: typeof ChildProcessSpawner.ChildProcessSpawner.Service
) =>
  secretStoreLayer.pipe(
    Layer.provide(Layer.succeed(Settings, settings)),
    Layer.provide(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, command)
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ RAT_KING_SECRET_SOURCE: "agent-secrets" })
      )
    )
  );

const storeWith = (text: string, code = 0) =>
  storeUsing(spawner([out(text)], code));

const leaseFailures = {
  denied: "failed to acquire lease: RPC error -32000: permission denied",
  "no such key":
    'failed to acquire lease: RPC error -32000: secret "fixture": secret not found',
  "store not answering": "Failed to connect to daemon",
  "timed out":
    "failed to acquire lease: daemon unresponsive (timeout after 9s)",
  unknown: "unexpected private detail: timeout",
};

it.effect.prop(
  "lease errors expose only exit and kind across both command versions; only transient failures get at most two retries",
  [
    Schema.Literals([
      "denied",
      "no such key",
      "store not answering",
      "timed out",
      "unknown",
    ]),
    Schema.Boolean,
    integer(1, 3),
    integer(1, 125),
  ],
  ([kind, legacy, failures, code]) =>
    Effect.gen(function* leaseFailuresAreSafe() {
      const retry = kind === "timed out" || kind === "store not answering";

      const failure = JSON.stringify({
        error: { message: leaseFailures[kind] },
        ok: false,
        private: "never copy me",
      });

      let calls = 0;

      const command = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          calls += 1;

          if (calls > failures) {
            return handle([out("fixture-value")]);
          }

          return legacy
            ? handle([out(failure)], code)
            : handle([out("not-a-value")], code, failure);
        })
      );

      const fiber = yield* SecretStore.use((store) =>
        store.lease("fixture")
      ).pipe(
        Effect.provide(storeUsing(command)),
        Effect.result,
        Effect.forkChild
      );

      yield* TestClock.adjust("4 seconds");

      const result = yield* Fiber.join(fiber);

      expect(calls).toBe(retry ? Math.min(failures + 1, 3) : 1);

      if (retry && failures < 3) {
        expect(Redacted.value(Result.getOrThrow(result))).toBe("fixture-value");
      } else {
        expect(result).toMatchObject({
          failure: {
            reason: `Secret store refused the identity lease: ${kind} (exit ${code})`,
          },
        });
      }
    }),
  { arbitrary: { runs: 30 } }
);

it.effect.prop(
  "the first lease gets 12.5 seconds for the secrets CLI’s 12-second socket wait, and even three hangs finish within 16 seconds",
  [integer(12_000, 12_499)],
  ([elapsed]) =>
    Effect.gen(function* boundedLease() {
      let calls = 0;

      const hanging = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          calls += 1;

          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Expected a single command");
          }

          expect(command.options.forceKillAfter).toBeDefined();
          expect(command.args.includes("--timeout")).toBe(calls > 1);

          return { ...handle([]), exitCode: Effect.never };
        })
      );

      const fiber = yield* SecretStore.use((store) =>
        store.lease("fixture")
      ).pipe(
        Effect.provide(storeUsing(hanging)),
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust(elapsed);
      expect(calls).toBe(1);
      yield* TestClock.adjust(16_000 - elapsed);
      expect(calls).toBe(3);
      expect(fiber.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(fiber)).reason).toBe(
        "Secret store refused the identity lease: timed out (no exit code)"
      );
    }),
  { arbitrary: { runs: 4 } }
);

it.effect.prop(
  "a failing lease cannot put whole or partial values from either stream into errors, even alongside misleading not-found text",
  [id, integer(1, 125)],
  ([n, code]) =>
    Effect.gen(function* privateLeaseOutput() {
      const value = `fixture-private-${n}-never-display`;

      for (const text of [
        value,
        value.slice(0, 12),
        JSON.stringify({
          error: {
            message: `failed to acquire lease: secret not found in ${value}`,
          },
          ok: false,
        }),
      ]) {
        for (const stderr of [true, false]) {
          const command = ChildProcessSpawner.make(() =>
            Effect.succeed(
              stderr ? handle([], code, text) : handle([out(text)], code)
            )
          );

          const error = yield* SecretStore.use((store) =>
            store.lease("fixture")
          ).pipe(Effect.provide(storeUsing(command)), Effect.flip);

          expect(error.reason).toBe(
            `Secret store refused the identity lease: unknown (exit ${code})`
          );
          expect(JSON.stringify(error)).not.toContain("fixture-priv");
        }
      }
    }),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "an identity command that cannot start is not retried",
  [Schema.Literals(["NotFound", "PermissionDenied"])],
  ([cause]) =>
    Effect.gen(function* failedStart() {
      let calls = 0;

      const command = ChildProcessSpawner.make(() =>
        Effect.suspend(() => {
          calls += 1;

          return Effect.fail(
            PlatformError.systemError({
              _tag: cause,
              method: "spawn",
              module: "ChildProcess",
            })
          );
        })
      );

      const fiber = yield* SecretStore.use((store) =>
        store.lease("fixture")
      ).pipe(
        Effect.provide(storeUsing(command)),
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(fiber)).reason).toContain(
        "command failed (no exit code)"
      );
      expect(calls).toBe(1);
    }),
  { arbitrary: { runs: 3 } }
);

const listing = (names: readonly string[]) =>
  JSON.stringify({
    ok: true,
    result: { secrets: names.map((name) => ({ name })) },
  });

it.effect.prop(
  "secret listing matches complete names only, not their prefixes or suffixes",
  [id],
  ([n]) =>
    Effect.gen(function* exactSecrets() {
      const name = `fixture-${n}`;

      const found = yield* SecretStore.use((store) => store.exists(name)).pipe(
        Effect.provide(storeWith(listing([`${name}-old`, `old-${name}`])))
      );

      expect(found).toBe(false);
    })
);

it.effect.prop(
  "secret listing finds an exact row without relying on row order",
  [id, Schema.Array(id)],
  ([n, siblings]) =>
    Effect.gen(function* presentSecret() {
      const name = `fixture-${n}`;

      const input = listing([
        ...siblings.map((sibling) => `other-${sibling}`),
        name,
      ]);

      expect(
        yield* SecretStore.use((store) => store.exists(name)).pipe(
          Effect.provide(storeWith(input))
        )
      ).toBe(true);
    })
);

it.effect.prop(
  "a failed secret command cannot report an identity even if its stdout looks valid",
  [id, integer(1, 125)],
  ([n, code]) =>
    Effect.gen(function* failedListing() {
      const name = `fixture-${n}`;

      const error = yield* SecretStore.use((store) => store.exists(name)).pipe(
        Effect.provide(storeWith(listing([name]), code)),
        Effect.flip
      );

      expect(error.reason).toBe("Cannot list the secret store");
    })
);

it.effect.prop(
  "a secret listing containing a non-string row refuses instead of returning absent",
  [id, Schema.Boolean],
  ([n, flag]) =>
    Effect.gen(function* corruptListing() {
      const raw = JSON.stringify({
        ok: true,
        result: { secrets: [{ name: flag ? n : null }] },
      });

      const error = yield* SecretStore.use((store) =>
        store.exists(`fixture-${n}`)
      ).pipe(Effect.provide(storeWith(raw)), Effect.flip);

      expect(error.reason).toBe("Cannot read the secret store list");
    })
);

it.effect.prop(
  "a negative secret-list acknowledgement cannot be accepted as a success",
  [id],
  ([n]) =>
    Effect.gen(function* negativeListing() {
      const name = `fixture-${n}`;

      const raw = JSON.stringify({
        ok: false,
        result: { secrets: [{ name }] },
      });

      const error = yield* SecretStore.use((store) => store.exists(name)).pipe(
        Effect.provide(storeWith(raw)),
        Effect.flip
      );

      expect(error.reason).toBe("Cannot read the secret store list");
    })
);

it.effect.prop(
  "locating an identity prefers fleet custody and does not probe a script fallback",
  [id],
  ([n]) =>
    Effect.gen(function* fleetCustody() {
      const secret = `rat_king_fleet_agent_fixture.row-${n}_identity`;

      const result = yield* locateIdentitySecret(`fixture/row-${n}`).pipe(
        Effect.provide(
          Layer.mock(SecretStore, {
            exists: (name) =>
              Effect.sync(() => {
                expect(name).toBe(secret);

                return true;
              }),
          })
        )
      );

      expect(result).toEqual({ held: true, secret });
    })
);

const service = {
  endpoint: "https://issuer.fixture.invalid",
  host: "fixture-issuer",
};

const issuerWith = (respond: (url: URL) => Response) =>
  Effect.gen(function* mockSignedIssuer() {
    const host = yield* identity("did:web:issuer.fixture.invalid");
    const encoded = yield* Schema.encodeEffect(Identity)(host);

    const http = HttpClient.make((request) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, respond(new URL(request.url)))
      )
    );

    return issuerLayer.pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.mock(Directory, {})),
      Layer.provide(
        Layer.mock(SecretStore, {
          lease: () => Effect.succeed(Redacted.make(JSON.stringify(encoded))),
        })
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        Layer.succeed(
          Settings,
          Settings.of({ ...settings, issuer: Option.some(service) })
        )
      )
    );
  });

it.effect.prop(
  "a bound name with no local key reports only its own directory retirement record and never mints",
  [
    Schema.Literals([
      "retired",
      "active",
      "offline",
      "other-name",
      "other-did",
    ]),
  ],
  ([status]) =>
    Effect.gen(function* missingLocalKey() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const directory = `${state}/directory.json`;
      const name = "fixture/worker";
      const did = "did:web:fixture.worker.fixture.invalid";
      const peer = yield* document(yield* identity(did));
      const retiredAt = "2026-10-26T02:01:39.334Z";

      yield* fs.writeFileString(
        directory,
        JSON.stringify({ [name]: { did, document: peer } })
      );

      const layers = yield* issuerWith((url) => {
        expect(url.pathname).toBe(
          "/xrpc/sh.mschf.ratking.mailbox.getPeerDocument"
        );
        expect(url.searchParams.get("did")).toBe(did);

        if (status === "offline") {
          return Response.json(
            { error: "MailboxUnavailable" },
            { status: 503 }
          );
        }

        return Response.json({
          document: peer,
          retired:
            status === "active"
              ? undefined
              : {
                  by: did,
                  did: status === "other-did" ? "did:web:other.invalid" : did,
                  name: status === "other-name" ? "fixture/other" : name,
                  retiredAt,
                },
        });
      });

      const refusal = yield* ensureIdentity(name).pipe(
        Effect.provide(layers),
        Effect.provideService(Settings, {
          ...settings,
          directory,
          issuer: Option.some(service),
          state,
        }),
        Effect.provide(
          Layer.mock(SecretStore, { exists: () => Effect.succeed(false) })
        ),
        Effect.flip
      );

      expect(refusal.reason).toBe(
        status === "retired"
          ? `The directory records ${name} as retired on ${retiredAt}; choose another name`
          : `Name ${name} already has an identity elsewhere; not minting`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a stalled retirement lookup frees the provision lock and ends in three seconds; successor and attach never look",
  [Schema.Literals(["provision", "successor", "attach"])],
  ([mode]) =>
    Effect.gen(function* stalledLookup() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const directory = `${state}/directory.json`;
      const name = "fixture/worker";
      const did = "did:web:fixture.worker.fixture.invalid";
      const peer = yield* document(yield* identity(did));
      const host = yield* identity("did:web:issuer.fixture.invalid");
      const encoded = yield* Schema.encodeEffect(Identity)(host);
      const asked = yield* Deferred.make<string>();

      yield* fs.writeFileString(
        directory,
        JSON.stringify({ [name]: { did, document: peer } })
      );

      const context = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(Directory, {}),
        Layer.mock(SecretStore, {
          exists: () => Effect.succeed(false),
          lease: (secret) =>
            Effect.sync(() => {
              expect(secret).toBe(service.host);

              return Redacted.make(JSON.stringify(encoded));
            }),
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(asked, request.url).pipe(
              Effect.andThen(Effect.never)
            )
          )
        ),
        Layer.succeed(
          Settings,
          Settings.of({
            ...settings,
            directory,
            issuer: Option.some(service),
            state,
          })
        )
      );

      const refusal = yield* (
        mode === "attach"
          ? Effect.asVoid(attachIdentity(name))
          : Effect.asVoid(ensureIdentity(name, undefined, mode === "successor"))
      ).pipe(
        Effect.flip,
        Effect.provide(issuerLayer.pipe(Layer.provideMerge(context))),
        Effect.forkChild
      );

      if (mode === "provision") {
        yield* Deferred.await(asked);
        yield* withLock(`${state}/locks`, "provision", Effect.void);
        yield* TestClock.adjust(3000);
      }

      expect((yield* Fiber.join(refusal)).reason).toBe(
        {
          attach: `This machine holds no key for ${name} (secret ${secretName(name)})`,
          provision: `Name ${name} already has an identity elsewhere; not minting`,
          successor: "Successor identity is unavailable; no key was minted",
        }[mode]
      );
      expect(yield* Deferred.isDone(asked)).toBe(mode === "provision");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "issuer resumes directory pagination with the opaque cursor and stops when it disappears",
  [id, integer(2, 5)],
  ([n, count]) =>
    Effect.gen(function* issuerCursor() {
      const seen: (string | null)[] = [];

      const layers = yield* issuerWith((url) => {
        seen.push(url.searchParams.get("cursor"));
        expect(url.pathname).toBe(ListNames.Method.path);

        return Response.json({
          names: [],
          ...(seen.length < count
            ? { cursor: `page ${seen.length} / ${n}` }
            : undefined),
        });
      });

      expect(
        yield* Issuer.use((issuer) => issuer.names).pipe(Effect.provide(layers))
      ).toEqual([]);
      expect(seen).toEqual([
        null,
        ...Array.from(
          { length: count - 1 },
          (_, index) => `page ${index + 1} / ${n}`
        ),
      ]);
    }),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "issuer stops at the directory page cap even when every response has another cursor",
  [id],
  ([n]) =>
    Effect.gen(function* issuerPageCap() {
      const seen: string[] = [];

      const layers = yield* issuerWith((url) => {
        seen.push(url.href);

        return Response.json({ cursor: `page-${n}-${seen.length}`, names: [] });
      });

      const logs: string[] = [];

      yield* Issuer.use((issuer) => issuer.names).pipe(
        Effect.provide(
          Layer.merge(
            layers,
            Logger.layer([
              Logger.make(({ message }) => logs.push(String(message))),
            ])
          )
        )
      );
      expect(seen).toHaveLength(20);
      expect(logs.join(" ")).toContain("Partial issuer directory; use match:");
    }),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "issuer refuses a successful registration response naming a different DID",
  [id],
  ([n]) =>
    Effect.gen(function* misboundRegistration() {
      const own = yield* identity(`did:web:fixture-${n}.invalid`);
      const publicDocument = yield* document(own);
      const other = `did:web:other-${n}.invalid`;
      const layers = yield* issuerWith(() => Response.json({ did: other }));

      const error = yield* Issuer.use((issuer) =>
        issuer.ensure(`fixture-${n}`, publicDocument)
      ).pipe(Effect.provide(layers), Effect.flip);

      expect(error.reason).toContain(`to ${other}, not ${own.did}`);
    }),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "issuer avoids duplicating an error code repeated verbatim as its message",
  [id, integer(400, 499)],
  ([n, status]) =>
    Effect.gen(function* repeatedIssuerError() {
      const code = `FixtureFailure${n}`;

      const layers = yield* issuerWith(() =>
        Response.json({ error: code, message: code }, { status })
      );

      const error = yield* Issuer.use((issuer) => issuer.directory({})).pipe(
        Effect.provide(layers),
        Effect.flip
      );

      expect(error.reason).toBe(
        `Issuer refused ${ListNames.Method.nsid} (HTTP ${status}; ${code})`
      );
    }),
  { arbitrary: { runs: 12 } }
);
