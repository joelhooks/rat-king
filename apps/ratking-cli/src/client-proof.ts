import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Defs from "@rat-king/lexicon/defs";
import { ownIdentity, prepare } from "@rat-king/mailbox-client";
import {
  clipDetail,
  EXCHANGE_MS,
  OUTAGE_MS,
  outageFailure,
  ProofSteps,
  RECONNECT_MS,
  runProof,
  StepFailed,
  unreachableCause,
} from "@rat-king/ratking-client/client-proof";
import type {
  ProofClassValue,
  ProofModeValue,
  ProofTrace,
  ProofVerdictValue,
} from "@rat-king/ratking-client/client-proof";
import {
  loadSettings,
  ServiceIssuer,
  Settings,
} from "@rat-king/ratking-client/config";
import { directoryLayer } from "@rat-king/ratking-client/directory";
import { reasonOf } from "@rat-king/ratking-client/errors";
import { ensureIdentity } from "@rat-king/ratking-client/identity";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { Issuer, issuerLayer } from "@rat-king/ratking-client/issuer";
import { runCommand } from "@rat-king/ratking-client/process";
import { Inbox, RatKing, ratKingLayer } from "@rat-king/ratking-client/ratking";
import type { Deliver } from "@rat-king/ratking-client/ratking";
import {
  SecretError,
  SecretStore,
  secretStoreLayer,
} from "@rat-king/ratking-client/secrets";
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Predicate,
  Result,
  Schedule,
  Schema,
  Scope,
} from "effect";
import type { Redacted } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient } from "effect/http";

export const PROOF_SCHEMA = "rat-king.client-proof.v1";

export interface ProofNames {
  readonly receiver: string;
  readonly sender: string;
}

export const hostLabel = (host: string) =>
  (host.toLowerCase().split(".")[0] ?? "")
    .replaceAll(/[^a-z0-9]/gu, "")
    .slice(0, 9) || "host";

export const shortTree = (tree: string) =>
  /^[0-9a-f]{7,40}$/u.test(tree) ? tree.slice(0, 7) : "0000000";

export const proofNames = (
  host: string,
  tree: string,
  nonce: string
): ProofNames => {
  const suffix = nonce
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/gu, "")
    .slice(0, 4)
    .padEnd(4, "0");

  const stem = `client-proof/canary-${hostLabel(host)}-${shortTree(tree)}-${suffix}`;

  return { receiver: `${stem}-b`, sender: `${stem}-a` };
};

export const scrubbedEnvironment = (
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      value === undefined ||
      key.startsWith("MUSTER_") ||
      (key.startsWith("RATKING_") && key !== "RATKING_CONFIG")
        ? []
        : [[key, value] as const]
    )
  );

export interface ProofContext {
  readonly dirty: boolean;
  readonly host: string;
  readonly nonce: string;
  readonly root: string;
  readonly tree: string;
}

export type OutageReport =
  | { readonly reason: string; readonly skipped: true }
  | {
      readonly afterMiB: number;
      readonly growthMiB: number;
      readonly midMiB: number;
      readonly ms: number;
      readonly reconnectMs: number;
      readonly retries: number;
      readonly startMiB: number;
    };

export interface Observed {
  mailbox?: string;
  outage?: OutageReport;
}

const failure = (kind: ProofClassValue, detail: string) =>
  new StepFailed({ class: kind, detail });

const proofFailure =
  (prefix: string) =>
  (error: { readonly _tag: string }): StepFailed =>
    Schema.is(StepFailed)(error)
      ? error
      : new StepFailed({
          class: "proof",
          detail: `${prefix}: ${reasonOf(error)}`,
          unreachable: unreachableCause(error),
        });

export const recheckFailure = (error: { readonly _tag: string }) =>
  failure(
    Cause.isTimeoutError(error) || unreachableCause(error)
      ? "mailbox-unavailable"
      : "proof",
    `authenticated issuer read failed: ${reasonOf(error)}`
  );

const Version = Schema.Struct({ commit: Schema.String });

const isReceiptEvent = Schema.is(Defs.ReceiptEvent);

const unavailable = (detail: string) => () =>
  failure("mailbox-unavailable", detail);

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

export const proofState = Effect.fn("ClientProof.state")(function* proofState(
  hostDirectory: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const state = yield* fs.makeTempDirectoryScoped({
    prefix: "rat-king-client-proof-",
  });

  const directory = path.join(state, "directory.json");
  const copied = yield* fs.readFileString(hostDirectory).pipe(Effect.option);

  if (Option.isSome(copied)) {
    yield* fs.writeFileString(directory, copied.value, { mode: 0o600 });
  }

  return { directory, state };
});

const isolatedSettings = Layer.effect(
  Settings,
  Effect.gen(function* isolatedSettings() {
    const loaded = yield* loadSettings();
    const { directory, state } = yield* proofState(loaded.directory);

    return Settings.of({ ...loaded, directory, state });
  })
);

const memoryStore = Layer.effect(
  SecretStore,
  Effect.gen(function* memoryStore() {
    const host = yield* SecretStore;
    const settings = yield* Settings;
    const keys = new Map<string, Redacted.Redacted>();

    const issuerSecret = Option.match(settings.issuer, {
      onNone: () => null,
      onSome: (issuer) =>
        Schema.is(ServiceIssuer)(issuer) ? issuer.host : null,
    });

    return SecretStore.of({
      add: (name, value) =>
        Effect.sync(() => {
          keys.set(name, value);
        }),
      exists: (name) => Effect.succeed(keys.has(name)),
      lease: (name) => {
        const held = keys.get(name);

        if (held !== undefined) {
          return Effect.succeed(held);
        }

        return name === issuerSecret
          ? host.lease(name)
          : Effect.fail(
              new SecretError({
                reason:
                  "client-proof reads only its own throwaway keys and the host issuer identity",
              })
            );
      },
    });
  })
).pipe(Layer.provide(secretStoreLayer));

export const proofBase = issuerLayer.pipe(
  Layer.provideMerge(memoryStore),
  Layer.provideMerge(directoryLayer),
  Layer.provideMerge(isolatedSettings),
  Layer.provideMerge(platform)
);

const until = <A>(
  check: Effect.Effect<Option.Option<A>, StepFailed>
): Effect.Effect<A, StepFailed> =>
  check.pipe(
    Effect.repeat({
      schedule: Schedule.spaced("250 millis"),
      until: Option.isSome,
    }),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(failure("proof", "Polling stopped before a result")),
        onSome: Effect.succeed,
      })
    )
  );

export interface OutageProxy {
  readonly refuse: Effect.Effect<void>;
  readonly restore: Effect.Effect<void>;
  readonly url: string;
}

export const outageProxy = (target: URL) =>
  Effect.acquireRelease(
    Effect.callback<
      {
        readonly link: { offline: boolean };
        readonly port: number;
        readonly server: ReturnType<typeof createServer>;
        readonly sockets: Set<Socket>;
      },
      StepFailed
    >((resume) => {
      const sockets = new Set<Socket>();
      const link = { offline: false };

      const server = createServer((client) => {
        if (link.offline) {
          client.destroy();

          return;
        }

        const upstream = createConnection({
          host: target.hostname,
          port: Number(target.port) || 80,
        });

        const drop = () => {
          client.destroy();
          upstream.destroy();
          sockets.delete(client);
          sockets.delete(upstream);
        };

        sockets.add(client);
        sockets.add(upstream);
        client.on("error", drop).on("close", drop).pipe(upstream);
        upstream.on("error", drop).on("close", drop).pipe(client);
      });

      const refused = (error: Error) => {
        resume(Effect.fail(failure("proof", `outage proxy: ${error.message}`)));
      };

      server.once("error", refused);

      server.listen(0, "127.0.0.1", () => {
        server.off("error", refused);

        const address = server.address();

        resume(
          Predicate.hasProperty(address, "port") &&
            Predicate.isNumber(address.port)
            ? Effect.succeed({ link, port: address.port, server, sockets })
            : Effect.fail(failure("proof", "outage proxy has no port"))
        );
      });
    }),
    ({ server, sockets }) =>
      Effect.sync(() => {
        for (const socket of sockets) {
          socket.destroy();
        }

        server.close();
      })
  ).pipe(
    Effect.map(({ link, port, sockets }): OutageProxy => ({
      refuse: Effect.sync(() => {
        link.offline = true;

        for (const socket of sockets) {
          socket.destroy();
        }
      }),
      restore: Effect.sync(() => {
        link.offline = false;
      }),
      url: `http://127.0.0.1:${port}`,
    }))
  );

type Collector = () => void;

const isCollector = (value: unknown): value is Collector =>
  Predicate.isFunction(value);

const garbageCollector = Effect.sync(() => {
  setFlagsFromString("--expose-gc");

  const inContext = Result.try(() => {
    const found: unknown = runInNewContext("gc");

    return isCollector(found) ? found : undefined;
  });

  return isCollector(globalThis.gc)
    ? globalThis.gc
    : Result.getOrUndefined(inContext);
});

const mebibytes = (bytes: number) => Math.round(bytes / 1_048_576);

interface Received {
  readonly encrypted: boolean;
  readonly id: string;
  readonly verified: boolean;
}

export const liveProofSteps = (context: ProofContext, observed: Observed) =>
  Layer.effect(
    ProofSteps,
    Effect.gen(function* buildProofSteps() {
      const lifetime = yield* Scope.Scope;
      const names = proofNames(context.host, context.tree, context.nonce);
      const session = `client-proof-${context.nonce}`;
      const minted: string[] = [];
      const received = yield* Deferred.make<Received>();
      let reader: Scope.Closeable | undefined;
      let proxy: OutageProxy | undefined;

      const services = yield* Effect.cached(
        Layer.buildWithScope(proofBase, lifetime).pipe(
          Effect.mapError(proofFailure("config"))
        )
      );

      const client = services.pipe(
        Effect.flatMap((base) =>
          Layer.buildWithScope(Layer.fresh(ratKingLayer), lifetime).pipe(
            Effect.provide(base)
          )
        ),
        Effect.mapError(proofFailure("client"))
      );

      const receiver = yield* Effect.cached(
        Effect.gen(function* behindProxy() {
          const base = yield* services;
          const settings = Context.get(base, Settings);
          const target = new URL(settings.endpoint);

          if (target.protocol === "http:") {
            proxy = yield* outageProxy(target).pipe(Scope.provide(lifetime));
          }

          return yield* Layer.buildWithScope(
            Layer.fresh(ratKingLayer),
            lifetime
          ).pipe(
            Effect.provide(
              Context.add(
                base,
                Settings,
                Settings.of({
                  ...settings,
                  endpoint: proxy?.url ?? settings.endpoint,
                })
              )
            ),
            Effect.mapError(proofFailure("client"))
          );
        })
      );

      const sender = yield* Effect.cached(client);

      const deliver: Deliver = (inbound, _settled, ack) =>
        "record" in inbound ||
        inbound.from !== names.sender ||
        !inbound.body.includes(context.nonce)
          ? Effect.void
          : Deferred.succeed(received, {
              encrypted: inbound.encrypted === true,
              id: inbound.id,
              verified: inbound.verified,
            }).pipe(
              Effect.andThen(
                ack === undefined ? Effect.void : Effect.forkIn(ack, lifetime)
              ),
              Effect.asVoid
            );

      const stopReader = Effect.suspend(() => {
        const open = reader;
        reader = undefined;

        return open === undefined ? Effect.void : Scope.close(open, Exit.void);
      });

      const health = Effect.gen(function* health() {
        const base = yield* services;
        const settings = Context.get(base, Settings);
        const http = Context.get(base, HttpClient.HttpClient);

        const response = yield* http
          .get(new URL("/.well-known/rat-king/version", settings.endpoint).href)
          .pipe(
            Effect.timeout("10 seconds"),
            Effect.mapError(unavailable("mailbox version read failed"))
          );

        if (response.status !== 200) {
          return yield* unavailable(
            `mailbox version answered HTTP ${response.status}`
          )();
        }

        const version = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Version)),
          Effect.mapError(unavailable("mailbox version body is invalid"))
        );

        observed.mailbox = version.commit;

        return yield* Effect.void;
      });

      const recheck = Effect.gen(function* recheck() {
        const base = yield* services;
        const settings = Context.get(base, Settings);

        if (!Option.exists(settings.issuer, Schema.is(ServiceIssuer))) {
          return yield* health;
        }

        yield* Context.get(base, Issuer)
          .directory({ limit: 1 })
          .pipe(Effect.timeout("10 seconds"), Effect.mapError(recheckFailure));

        return yield* Effect.void;
      });

      const mint = Effect.gen(function* mint() {
        const base = yield* services;

        for (const name of [names.sender, names.receiver]) {
          minted.push(name);

          yield* ensureIdentity(name).pipe(
            Effect.provide(base),
            Effect.mapError(proofFailure(`mint ${name}`))
          );
        }
      });

      const lease = Effect.gen(function* lease() {
        const own = yield* receiver;
        const ratking = Context.get(own, RatKing);
        const inbox = Context.get(own, Inbox);
        const scope = yield* Scope.fork(lifetime);
        reader = scope;

        const facts: SessionFacts = {
          alive: (pid) => pid === process.pid,
          env: Option.some(names.receiver),
          pane: Option.none(),
          pid: process.pid,
          session,
        };

        yield* ratking.run(facts, deliver).pipe(Scope.provide(scope));

        yield* until(
          ratking.status.pipe(
            Effect.flatMap(({ reader: state }) => {
              if (Predicate.isTagged(state, "Live")) {
                return Effect.succeed(Option.some(state));
              }

              return Predicate.isTagged(state, "Refused") ||
                Predicate.isTagged(state, "SendOnly")
                ? Effect.fail(
                    failure("proof", `reader ${state._tag}: ${state.reason}`)
                  )
                : Effect.succeed(Option.none());
            })
          )
        );

        yield* until(
          inbox.holder.pipe(
            Effect.mapError(proofFailure("lease peek")),
            Effect.map(
              Option.filter(
                (holder) => holder.live && holder.session === session
              )
            )
          )
        );
      });

      const exchange = Effect.gen(function* exchange() {
        const own = yield* sender;
        const inbox = Context.get(own, Inbox);
        const ratking = Context.get(own, RatKing);
        const base = yield* services;
        const settings = Context.get(base, Settings);

        yield* inbox
          .attach(names.sender)
          .pipe(Effect.mapError(proofFailure("attach sender")));

        const sent = yield* ratking
          .send(names.receiver, `client-proof nonce ${context.nonce}`, {
            encrypt: true,
            queue: false,
            summary: "client-proof nonce",
          })
          .pipe(Effect.mapError(proofFailure("send")));

        yield* Effect.gen(function* confirm() {
          const got = yield* Deferred.await(received);

          if (got.id !== sent.id || !got.verified || !got.encrypted) {
            return yield* failure(
              "proof",
              `receiver saw ${got.id} verified=${got.verified} encrypted=${got.encrypted}, sent ${sent.id}`
            );
          }

          const identity = yield* ensureIdentity(names.receiver).pipe(
            Effect.provide(base),
            Effect.mapError(proofFailure("receiver key"))
          );

          const mailbox = yield* prepare({
            endpoint: settings.endpoint,
            own: yield* ownIdentity(identity).pipe(
              Effect.mapError(proofFailure("receiver key"))
            ),
            peers: [],
            serviceDid: settings.serviceDid,
          }).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              Context.get(base, HttpClient.HttpClient)
            ),
            Effect.mapError(proofFailure("receiver mailbox"))
          );

          yield* until(
            mailbox.mailbox.poll(0).pipe(
              Effect.mapError(proofFailure("ack poll")),
              Effect.map((batch) =>
                Option.liftPredicate(
                  batch.events.some(
                    (event) =>
                      isReceiptEvent(event) &&
                      event.receipt.message.messageId === sent.id &&
                      event.receipt.state === "acked"
                  ),
                  Boolean
                )
              )
            )
          );

          return yield* Effect.void;
        }).pipe(
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: EXCHANGE_MS,
            orElse: () =>
              Effect.fail(
                failure(
                  "proof",
                  `nonce not consumed and acked within ${EXCHANGE_MS / 1000} s`
                )
              ),
          })
        );
      });

      const outage = Effect.gen(function* outage() {
        const offline = proxy;

        if (offline === undefined) {
          observed.outage = {
            reason: "mailbox endpoint is not plain http",
            skipped: true,
          };

          return yield* Effect.void;
        }

        const own = yield* receiver;
        const ratking = Context.get(own, RatKing);
        const inbox = Context.get(own, Inbox);
        const collect = yield* garbageCollector;

        if (collect === undefined) {
          return yield* failure(
            "proof",
            "gc is unavailable, so retained heap cannot be measured"
          );
        }

        const heap = Effect.sync(() => {
          collect();
          collect();

          return process.memoryUsage().heapUsed;
        });

        let left = false;
        let retries = 0;

        const watcher = yield* ratking.status.pipe(
          Effect.tap(({ reader: state }) =>
            Effect.sync(() => {
              if (!Predicate.isTagged(state, "Live")) {
                left = true;
              }

              if (Predicate.isTagged(state, "Retrying")) {
                retries = Math.max(retries, state.attempt);
              }
            })
          ),
          Effect.repeat(Schedule.spaced("250 millis")),
          Effect.forkChild
        );

        const start = yield* heap;
        const began = yield* Clock.currentTimeMillis;

        yield* offline.refuse;
        yield* Effect.sleep(OUTAGE_MS / 2);

        const mid = yield* heap;

        yield* Effect.sleep(OUTAGE_MS / 2);
        yield* offline.restore;

        const restored = yield* Clock.currentTimeMillis;

        yield* until(
          Effect.all([ratking.status, inbox.holder]).pipe(
            Effect.mapError(proofFailure("reconnect peek")),
            Effect.map(([status, holder]) =>
              Option.liftPredicate(
                Predicate.isTagged(status.reader, "Live") &&
                  Option.exists(
                    holder,
                    (current) => current.live && current.session === session
                  ),
                Boolean
              )
            )
          )
        ).pipe(
          Effect.timeoutOrElse({
            duration: RECONNECT_MS,
            orElse: () =>
              Effect.fail(
                failure(
                  "proof",
                  `reader did not reconnect within ${RECONNECT_MS / 1000} s of the mailbox returning`
                )
              ),
          })
        );

        const reconnected = yield* Clock.currentTimeMillis;

        yield* Fiber.interrupt(watcher);

        const after = yield* heap;

        observed.outage = {
          afterMiB: mebibytes(after),
          growthMiB: mebibytes(after - start),
          midMiB: mebibytes(mid),
          ms: reconnected - began,
          reconnectMs: reconnected - restored,
          retries,
          startMiB: mebibytes(start),
        };

        if (!left) {
          return yield* failure(
            "proof",
            `reader never left Live during a ${OUTAGE_MS / 1000} s mailbox outage`
          );
        }

        const leaked = outageFailure({ after, mid, start });

        return leaked === undefined
          ? yield* Effect.void
          : yield* failure("proof", leaked);
      });

      const release = Effect.gen(function* release() {
        const inbox = Context.get(yield* receiver, Inbox);

        yield* stopReader;

        yield* until(
          inbox.holder.pipe(
            Effect.mapError(proofFailure("release peek")),
            Effect.map((holder) =>
              Option.liftPredicate(
                Option.isNone(holder) || !holder.value.live,
                Boolean
              )
            )
          )
        );
      });

      const retire = Effect.gen(function* retire() {
        yield* stopReader;

        const failures: string[] = [];

        const pending = minted.splice(0);

        for (const name of pending) {
          const outcome = yield* Effect.gen(function* retireOne() {
            const own = yield* client;

            yield* Context.get(own, Inbox).attach(name);
            yield* Context.get(own, RatKing).retire(Option.none());
          }).pipe(Effect.result);

          if (Result.isFailure(outcome)) {
            minted.push(name);
            failures.push(`${name}: ${reasonOf(outcome.failure)}`);
          }
        }

        if (failures.length > 0) {
          return yield* failure("proof", `retire ${failures.join("; ")}`);
        }

        return yield* Effect.void;
      });

      const importGraphs = Effect.forEach(
        [
          "packages/pi-ratking/src/extension.ts",
          "apps/ratking-cli/src/main.ts",
        ],
        (file) =>
          Effect.tryPromise({
            catch: (error) =>
              failure(
                "build",
                Predicate.isError(error)
                  ? error.message
                  : `module import failed: ${file}`
              ),
            // oxlint-disable-next-line typescript/promise-function-async -- The smoke loads module graphs by runtime path, and a dynamic import is a Promise.
            try: (): Promise<object> =>
              import(pathToFileURL(`${context.root}/${file}`).href),
          })
      ).pipe(
        Effect.flatMap(([extension]) =>
          Predicate.hasProperty(extension, "default") &&
          Predicate.isFunction(extension.default)
            ? Effect.void
            : Effect.fail(
                failure("build", "pi-ratking extension has no default export")
              )
        )
      );

      return ProofSteps.of({
        exchange,
        health,
        importGraphs,
        lease,
        mint,
        outage,
        recheck,
        release,
        retire,
      });
    })
  );

export const treeOf = (root: string) =>
  Effect.all([
    runCommand(["git", "-C", root, "rev-parse", "HEAD"]),
    runCommand([
      "git",
      "-C",
      root,
      "status",
      "--porcelain",
      "--untracked-files=no",
    ]),
  ]).pipe(
    Effect.map(([head, status]) => ({
      dirty: status.code !== 0 || status.stdout.trim() !== "",
      tree: head.code === 0 ? head.stdout.trim() : "",
    })),
    Effect.orElseSucceed(() => ({ dirty: true, tree: "" })),
    Effect.provide(NodeServices.layer)
  );

export type ProofReceipt = ProofVerdictValue & {
  readonly dirty: boolean;
  readonly host: string;
  readonly leakProof: boolean;
  readonly mailbox?: string;
  readonly names?: readonly string[];
  readonly outage?: OutageReport;
  readonly schema: typeof PROOF_SCHEMA;
  readonly tree: string;
};

export interface ProofRun {
  context?: ProofContext;
  signal?: string;
  readonly trace: ProofTrace;
}

const mintedNames = (context: ProofContext) => {
  const names = proofNames(context.host, context.tree, context.nonce);

  return [names.sender, names.receiver];
};

const reachedMint = (step: string | undefined) =>
  step !== undefined && step !== "import" && step !== "health";

const crashDetail = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  return Predicate.isError(error)
    ? `${error.name}: ${error.message}`
    : "proof crashed";
};

export const receiptOfExit = (
  exit: Exit.Exit<ProofReceipt, unknown>,
  run: ProofRun,
  mode: ProofModeValue,
  ms: number
): ProofReceipt => {
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  const step = run.trace.step ?? "import";
  const interrupted = Cause.hasInterrupts(exit.cause);

  const detail = interrupted
    ? `interrupted${run.signal === undefined ? "" : ` by ${run.signal}`} during ${step}`
    : `crashed during ${step}: ${crashDetail(exit.cause)}`;

  const receipt: ProofReceipt = {
    dirty: run.context?.dirty ?? true,
    failure: {
      class: interrupted || reachedMint(step) ? "proof" : "build",
      detail: clipDetail(detail),
      step,
    },
    host: hostLabel(run.context?.host ?? hostname()),
    leakProof: false,
    mode,
    ms,
    schema: PROOF_SCHEMA,
    steps: [],
    tree: run.context?.tree ?? "",
    verdict: "fail",
  };

  if (run.trace.cleanup !== undefined) {
    Object.assign(receipt, { cleanup: run.trace.cleanup });
  }

  if (run.context !== undefined && reachedMint(run.trace.step)) {
    Object.assign(receipt, { names: mintedNames(run.context) });
  }

  return receipt;
};

export const exitCodeOf = (
  receipt: Pick<ProofVerdictValue, "failure" | "verdict">
) => {
  if (receipt.verdict === "ok") {
    return 0;
  }

  return receipt.failure?.class === "mailbox-unavailable" ? 75 : 1;
};

export const proveClient = Effect.fn("ClientProof.prove")(function* proveClient(
  mode: ProofModeValue,
  context: ProofContext,
  trace: ProofTrace = {}
) {
  const observed: Observed = {};

  const verdict = yield* runProof(mode, undefined, trace).pipe(
    Effect.provide(liveProofSteps(context, observed))
  );

  const measured =
    observed.outage !== undefined && !("skipped" in observed.outage);

  const receipt: ProofReceipt = {
    ...verdict,
    dirty: context.dirty,
    host: hostLabel(context.host),
    leakProof:
      measured &&
      verdict.steps.some((record) => record.step === "outage" && record.ok),
    schema: PROOF_SCHEMA,
    tree: context.tree,
  };

  if (observed.mailbox !== undefined) {
    Object.assign(receipt, { mailbox: observed.mailbox });
  }

  if (observed.outage !== undefined) {
    Object.assign(receipt, { outage: observed.outage });
  }

  if (verdict.steps.some((record) => record.step === "mint")) {
    Object.assign(receipt, { names: mintedNames(context) });
  }

  return receipt;
});

export const proveTree = Effect.fn("ClientProof.proveTree")(function* proveTree(
  mode: ProofModeValue,
  root: string,
  run: ProofRun
) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(16);
  const { dirty, tree } = yield* treeOf(root);

  const context: ProofContext = {
    dirty,
    host: hostname(),
    nonce: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
      ""
    ),
    root,
    tree,
  };

  run.context = context;

  return yield* proveClient(mode, context, run.trace);
}, Effect.provide(SecureRandom.layerWebCrypto));

export const proofRuntime = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(scrubbedEnvironment(process.env))
    ),
    Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)]))
  );
