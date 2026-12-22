/* oxlint-disable typescript/promise-function-async -- DO RPC, provider streams and upstream storage are Promise boundaries. */
// @effect-diagnostics asyncFunction:off -- Durable Object and upstream SDK adapter.
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { open, seal, suite } from "@rat-king/envelope";
import { equalBytes } from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Defs from "@rat-king/lexicon/defs";
import { DurableObject } from "cloudflare:workers";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  DateTime,
  Effect,
  Layer,
  Redacted,
  Option,
  Schema,
} from "effect";
import type { Scope } from "effect";

import {
  createLimitTables,
  hostedLimits,
  limitsFor,
  pauseAfter,
  retryDelay,
} from "./hosted-limits.ts";
import type { HostedLimits, LimitBindings } from "./hosted-limits.ts";
import { journalSqlite } from "./journal-sqlite.ts";
import {
  Journal,
  AgentJournal,
  AgentKeys,
  AgentMailbox,
  drainMailbox,
  dropQuestion,
  dropReason,
} from "./mailbox-loop.ts";
import type { LoopKeys, LoopMailbox } from "./mailbox-loop.ts";
import { ModelAccess, modelGatewayLayer } from "./model-access.ts";
import { originFetch } from "./model-egress.ts";
import { piDurableLayer } from "./pi-durable.ts";
import { HarnessFailure } from "./port.ts";
import { durableSqlite } from "./sqlite.ts";

export interface HostedBindings extends LimitBindings {
  readonly HOSTED_AGENTS: string;
  readonly AGENT_WAKE_SINCE?: string;
  readonly AGENT_IDENTITIES_CREDENTIAL: string;
  readonly AGENT_MODEL: string;
  readonly MODEL_GATEWAY_BASE_URL?: string;
  readonly MODEL_GATEWAY_CREDENTIAL?: string;
  readonly MODEL_GATEWAY_MODEL?: string;
  readonly CLAUDE_SIDECAR_BASE_URL?: string;
  readonly CLAUDE_SIDECAR_CREDENTIAL?: string;
}

const PrivateKey = Schema.Struct({
  crv: Schema.Literal("P-256"),
  d: Schema.String,
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
});

const Identity = Schema.Struct({
  agreement: PrivateKey,
  did: Schema.String,
  signing: PrivateKey,
});

const Identities = Schema.Array(Identity);

const guardedModelLayer = (
  env: HostedBindings,
  outbound: typeof fetch,
  limits: HostedLimits,
  incident: number,
  silenceMs: number,
  timeoutMs: number
) =>
  Layer.effect(
    ModelAccess,
    Effect.gen(function* guardedModel() {
      const mode = yield* Config.String("AGENT_MODEL");

      if (mode === "faux") {
        if (
          env.MODEL_GATEWAY_BASE_URL !== undefined ||
          env.MODEL_GATEWAY_CREDENTIAL !== undefined ||
          env.CLAUDE_SIDECAR_BASE_URL !== undefined ||
          env.CLAUDE_SIDECAR_CREDENTIAL !== undefined
        ) {
          return yield* new HarnessFailure({
            operation: "configure",
            reason: "Faux mode forbids gateway bindings",
          });
        }

        const models = createModels();
        const faux = fauxProvider({ api: "faux" });

        const answer = (signal: AbortSignal | undefined) =>
          limits.charge(signal) ?? fauxAssistantMessage("Faux agent answer.");

        models.setProvider(
          createProvider({
            api: {
              stream: (model, context, options) => {
                faux.setResponses([() => answer(options?.signal)]);

                return faux.provider.stream(model, context, options);
              },
              streamSimple: (model, context, options) => {
                faux.setResponses([() => answer(options?.signal)]);

                return faux.provider.streamSimple(model, context, options);
              },
            },
            auth: faux.provider.auth,
            id: faux.provider.id,
            models: faux.provider.getModels(),
            name: faux.provider.name,
          })
        );

        return ModelAccess.of({
          model: { modelId: "faux-1", provider: "faux" },
          models,
        });
      }

      if (mode !== "gateway") {
        return yield* new HarnessFailure({
          operation: "configure",
          reason: "Unknown agent model mode",
        });
      }

      const access = yield* ModelAccess.pipe(
        Effect.provide(modelGatewayLayer())
      );

      const provider = access.models.getProvider(access.model.provider);

      const baseUrl =
        access.model.provider === "claude-sidecar"
          ? env.CLAUDE_SIDECAR_BASE_URL
          : env.MODEL_GATEWAY_BASE_URL;

      if (!provider || baseUrl === undefined) {
        return yield* new HarnessFailure({
          operation: "configure",
          reason: "Missing gateway provider",
        });
      }

      const transport = (signal: AbortSignal | undefined) =>
        originFetch(baseUrl, outbound, limits.charge, {
          disconnected: () => {
            limits.disconnected(incident);
          },
          signal,
          silenceMs,
          timeoutMs,
        });

      const models = createModels();
      models.setProvider(
        createProvider({
          api: {
            stream: (model, context, options) =>
              provider.stream(model, context, {
                ...options,
                fetch: transport(options?.signal),
              }),
            streamSimple: (model, context, options) =>
              provider.streamSimple(model, context, {
                ...options,
                fetch: transport(options?.signal),
              }),
          },
          auth: provider.auth,
          id: provider.id,
          models: provider.getModels(),
          name: provider.name,
        })
      );

      return ModelAccess.of({ model: access.model, models });
    })
  );

export interface HostedAdapter<Env extends HostedBindings> {
  readonly liveDesk: (
    env: Env,
    name: string
  ) => Effect.Effect<string, HarnessFailure>;
  readonly desk: (
    env: Env,
    name: string
  ) => Effect.Effect<string, HarnessFailure>;
  readonly noticeSender: (
    env: Env,
    did: string,
    signing: CryptoKey
  ) => Pick<LoopMailbox, "send">;
  readonly mailbox: () => (
    env: Env,
    did: string,
    signing: CryptoKey
  ) => Effect.Effect<LoopMailbox, HarnessFailure, Scope.Scope>;
  readonly resolve: (env: Env) => LoopKeys["resolve"];
  readonly outbound: typeof fetch;
  readonly gatewaySilenceMs?: number;
  readonly gatewayTimeoutMs?: number;
}

export { unsettledThreshold } from "./hosted-limits.ts";

type DropTarget = Pick<Defs.MessageRefValue, "senderDid" | "messageId">;

type DrainTail = Promise<void> | Promise<boolean>;

const submittedRow = Schema.decodeUnknownOption(
  Schema.Struct({
    request_id: Schema.String,
    value: Schema.fromJsonString(Journal.cases.submitted),
  })
);

const otherStates = Object.keys(Journal.cases).filter(
  (tag) => tag !== "submitted"
);

const submittedTargets = (sql: SqlStorage) => {
  const candidates: DropTarget[] = [];

  const rows = sql.exec(
    "SELECT request_id, value FROM agent_loop WHERE CASE WHEN json_valid(value) THEN COALESCE(json_extract(value,'$._tag'),'') NOT IN (SELECT value FROM json_each(?)) ELSE 1 END",
    JSON.stringify(otherStates)
  );

  for (const row of rows) {
    const decoded = submittedRow(row);

    if (Option.isNone(decoded)) {
      return "MalformedJournal" as const;
    }

    const [senderDid, messageId, extra] = decoded.value.request_id.split("/");

    const message = Schema.decodeUnknownOption(Defs.MessageRef)({
      messageId,
      senderDid,
    });

    if (extra !== undefined || Option.isNone(message)) {
      return "MalformedJournal" as const;
    }

    candidates.push({
      messageId: message.value.messageId,
      senderDid: message.value.senderDid,
    });
  }

  return { candidates };
};

const drainInterval = 60_000;

const proveKeys = Effect.fn("Hosted.proveKeys")(
  function* proveKeys(keys: LoopKeys) {
    const recipientKeyId = `${keys.did}#encryption`;
    const signingKeyId = `${keys.did}#atproto`;
    const challenge = crypto.getRandomValues(new Uint8Array(32));

    const recipientKey = yield* keys.resolve(
      keys.did,
      recipientKeyId,
      "keyAgreement"
    );

    const signingKey = yield* keys.resolve(
      keys.did,
      signingKeyId,
      "authentication"
    );

    const payload = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.SigningPayload)
    )({
      aad: {
        messageId: "3m7x2ka4xv22a",
        recipientDid: keys.did,
        recipientKeyId,
        senderDid: keys.did,
      },
      body: challenge,
      suite,
      version: 1,
    });

    const envelope = yield* seal({
      payload,
      recipientKey,
      recipientKeyId,
      signingKey: keys.signing,
      signingKeyId,
    });

    const opened = yield* open({
      envelope,
      recipientDid: keys.did,
      recipientKey: keys.agreement,
      recipientKeyId,
      resolveSigningKey: () => Effect.succeed(signingKey),
    });

    if (!equalBytes(opened.body, challenge)) {
      return yield* new HarnessFailure({
        operation: "identity",
        reason: "Agent key proof failed",
      });
    }

    return yield* Effect.void;
  },
  Effect.mapError(
    () =>
      new HarnessFailure({
        operation: "identity",
        reason: "Published and configured agent keys must match",
      })
  )
);

export const activationTime = (value: string | undefined) => {
  if (
    value === undefined ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value)
  ) {
    return null;
  }

  const at = DateTime.make(value);
  const canonical = value.includes(".") ? value : value.replace("Z", ".000Z");

  return Option.isSome(at) && DateTime.formatIso(at.value) === canonical
    ? DateTime.toEpochMillis(at.value)
    : null;
};

export const makeHostedAgent = <Env extends HostedBindings>(
  adapter: HostedAdapter<Env>
) =>
  class HostedAgent extends DurableObject<Env> {
    private readonly database = durableSqlite({
      sql: this.ctx.storage.sql,
      transaction: (operation) => this.ctx.storage.transaction(operation),
    });
    private readonly mailbox = adapter.mailbox();
    private tail: DrainTail = Promise.resolve();
    private operations = 0;
    private drainInProgress = false;
    private wakes = 0;

    protected openStorage() {
      const { sql } = this.ctx.storage;
      sql.exec(
        "CREATE TABLE IF NOT EXISTS agent_loop (request_id TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );
      sql.exec(
        "CREATE TABLE IF NOT EXISTS agent_loop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );
      createLimitTables(sql);

      return openDurableObjectSqliteStorage(this.ctx.storage);
    }

    private harness(limits: HostedLimits, incident: number) {
      const silenceMs = adapter.gatewaySilenceMs ?? 45_000;
      const timeoutMs = adapter.gatewayTimeoutMs ?? 300_000;
      const { env } = this;
      const connect = this.openStorage.bind(this);

      return Layer.unwrap(
        Effect.gen(function* hostedHarness() {
          const storage = yield* Effect.tryPromise({
            catch: () =>
              new HarnessFailure({
                operation: "open",
                reason: "Cannot open hosted storage",
              }),
            try: connect,
          });

          const access = yield* ModelAccess;

          return piDurableLayer(
            storage,
            {
              models: access.models,
              registry: createRegistry(),
              settings: {
                retry: { baseDelayMs: 0, enabled: false, maxRetries: 0 },
                stream: { maxRetries: 0, timeoutMs },
              },
            },
            access.model,
            {
              thinkingLevel: access.model.provider === "faux" ? "off" : "low",
            },
            true
          );
        })
      ).pipe(
        Layer.provide(
          guardedModelLayer(
            env,
            adapter.outbound,
            limits,
            incident,
            silenceMs,
            timeoutMs
          )
        ),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
      );
    }

    private readonly keys = Effect.gen({ self: this }, function* agentKeys() {
      const identities = yield* Config.Redacted("AGENT_IDENTITIES_CREDENTIAL");
      const hosted = yield* Config.String("HOSTED_AGENTS");
      const did = this.ctx.id.name;

      const hosts = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.String))
      )(hosted);

      if (did === undefined || !hosts.includes(did)) {
        return yield* new HarnessFailure({
          operation: "identity",
          reason: "Agent DID is not hosted",
        });
      }

      const parsed = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Identities)
      )(Redacted.value(identities));

      const identity = parsed.find((entry) => entry.did === did);

      if (!identity) {
        return yield* new HarnessFailure({
          operation: "identity",
          reason: "Missing agent identity binding",
        });
      }

      return AgentKeys.of({
        agreement: yield* cryptoOperation(() =>
          crypto.subtle.importKey(
            "jwk",
            identity.agreement,
            { name: "ECDH", namedCurve: "P-256" },
            true,
            ["deriveBits"]
          )
        ),
        did,
        resolve: adapter.resolve(this.env),
        signing: yield* cryptoOperation(() =>
          crypto.subtle.importKey(
            "jwk",
            identity.signing,
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["sign"]
          )
        ),
      });
    }).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(this.env)))
    );

    private readonly journal = journalSqlite(this.database);

    private readonly verified = Effect.gen(
      { self: this },
      function* verified() {
        const keys = yield* this.keys;
        yield* proveKeys(keys);

        const hosts = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Array(Schema.String))
        )(this.env.HOSTED_AGENTS);

        return { hosts, keys };
      }
    );

    private readonly setup = Effect.gen({ self: this }, function* setup() {
      const config = limitsFor(this.env);

      if (
        config === null ||
        activationTime(this.env.AGENT_WAKE_SINCE) === null
      ) {
        return yield* new HarnessFailure({
          operation: "configure",
          reason:
            "Missing or invalid hosted activation cutoff, request budget, desk or thread limits",
        });
      }

      const { keys, hosts } = yield* this.verified;
      const desk = yield* adapter.liveDesk(this.env, config.desk);

      if (hosts.includes(desk)) {
        return yield* new HarnessFailure({
          operation: "configure",
          reason: "Notice desk cannot be hosted",
        });
      }

      yield* keys.resolve(desk, `${desk}#encryption`, "keyAgreement");

      return { ready: true };
    });

    checkActivation() {
      return Effect.runPromise(this.setup);
    }

    private dropBlock() {
      if (activationTime(this.env.AGENT_WAKE_SINCE) === null) {
        return "InvalidWakeSince";
      }

      if (limitsFor(this.env) === null) {
        return "InvalidLimits";
      }

      const tables = new Set(
        [
          ...this.ctx.storage.sql.exec(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('agent_loop','agent_loop_meta')"
          ),
        ].map((row) => row.name)
      );

      if (!tables.has("agent_loop_meta") || !(this.failures() > 0)) {
        return "NoFailedDrain";
      }

      return tables.has("agent_loop") ? null : "MissingJournal";
    }

    dropTarget() {
      if (this.operations > 0) {
        return "AgentBusy" as const;
      }

      return this.dropBlock() ?? submittedTargets(this.ctx.storage.sql);
    }

    private async track<A>(task: Promise<A>) {
      this.operations += 1;

      try {
        return await task;
      } finally {
        this.operations -= 1;
      }
    }

    drop(message: Defs.MessageRefValue) {
      const task = this.track(this.dropAfter(this.tail, message));
      this.tail = task;

      return task;
    }

    private async dropAfter(
      previous: DrainTail,
      message: Defs.MessageRefValue
    ) {
      await Promise.allSettled([previous]);

      if (this.dropBlock() !== null) {
        return false;
      }

      const dropped = await Effect.runPromise(
        Effect.scoped(
          Effect.gen({ self: this }, function* drop() {
            const { keys } = yield* this.verified;

            const mailbox = this.mailbox(this.env, keys.did, keys.signing);

            return yield* dropQuestion(mailbox, this.journal, message);
          })
        )
      );

      if (dropped) {
        this.meta(
          "last_drop_at",
          String(Effect.runSync(Clock.currentTimeMillis))
        );
        await this.wake();
      }

      return dropped;
    }

    async status() {
      const alarm = await this.ctx.storage.getAlarm();
      const now = Effect.runSync(Clock.currentTimeMillis);
      const { sql } = this.ctx.storage;

      const tables = new Set(
        [...sql.exec("SELECT name FROM sqlite_master WHERE type='table'")].map(
          (row) => row.name
        )
      );

      const meta = new Map(
        tables.has("agent_loop_meta")
          ? [
              ...sql.exec(
                "SELECT key,value FROM agent_loop_meta WHERE key IN ('failures','last_drain','paused_since','last_drop_at')"
              ),
            ].map((row) => [row.key, row.value] as const)
          : []
      );

      const paused = meta.get("last_drain") === "paused";

      return {
        consecutiveFailures: Number(meta.get("failures") ?? 0),
        drainInProgress: this.drainInProgress,
        lastDrop: meta.has("last_drop_at")
          ? { at: Number(meta.get("last_drop_at")), reason: dropReason }
          : null,
        nextDrainAt: paused ? null : alarm,
        paused,
        pausedSince: paused ? Number(meta.get("paused_since")) || null : null,
        queuedNotices: tables.has("agent_notices")
          ? Number(
              [
                ...sql.exec(
                  "SELECT count(*) AS n FROM agent_notices WHERE envelope IS NULL OR envelope<>''"
                ),
              ][0]?.n
            )
          : 0,
        requestsToday: tables.has("agent_usage")
          ? Number(
              [
                ...sql.exec(
                  "SELECT requests FROM agent_usage WHERE day=?",
                  Math.floor(now / 86_400_000)
                ),
              ][0]?.requests ?? 0
            )
          : 0,
      };
    }

    private nextDrainAt() {
      const { sql } = this.ctx.storage;

      sql.exec(
        "CREATE TABLE IF NOT EXISTS agent_loop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );

      const [row] = sql.exec(
        "SELECT value FROM agent_loop_meta WHERE key='next_drain_at'"
      );

      return row === undefined
        ? 0
        : Schema.decodeUnknownSync(Schema.NumberFromString)(row.value);
    }

    private reserveDrain(now: number, delay = drainInterval) {
      const next = now + delay;

      this.ctx.storage.sql.exec(
        "INSERT INTO agent_loop_meta VALUES ('next_drain_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        String(next)
      );

      return next;
    }

    override alarm(): Promise<void> {
      const task = this.track(this.drain(this.tail));
      this.tail = task;

      return task;
    }

    private failures() {
      const [row] = this.ctx.storage.sql.exec(
        "SELECT value FROM agent_loop_meta WHERE key='failures'"
      );

      return Number(row?.value ?? 0);
    }

    private meta(key: string, value: string) {
      this.ctx.storage.sql.exec(
        "INSERT INTO agent_loop_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        key,
        value
      );
    }

    private async pause(
      limits: HostedLimits,
      incident: number,
      generation: number
    ) {
      limits.pause(incident);
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO agent_loop_meta VALUES ('paused_since',?)",
        String(Effect.runSync(Clock.currentTimeMillis))
      );
      this.meta("last_drain", "paused");

      if (limits.hasNotices()) {
        await this.ctx.storage.setAlarm(
          Effect.runSync(Clock.currentTimeMillis) + 3_600_000
        );
        await Effect.runPromise(
          Effect.gen({ self: this }, function* notify() {
            const keys = yield* this.keys;

            const hosts = yield* Schema.decodeEffect(
              Schema.fromJsonString(Schema.Array(Schema.String))
            )(this.env.HOSTED_AGENTS);

            yield* limits.flush(
              keys,
              this.journal,
              adapter.noticeSender(this.env, keys.did, keys.signing),
              (name) => adapter.desk(this.env, name),
              hosts
            );
          }).pipe(
            Effect.catchCause(() =>
              Effect.logWarning(
                "Paused agent notice unavailable; retrying in one hour"
              )
            )
          )
        );
      }

      if (generation === this.wakes && !limits.hasNotices()) {
        await this.ctx.storage.deleteAlarm();
      }
    }

    private async execute(
      limits: HostedLimits,
      wakeSince: number,
      attempt: number,
      incident: number
    ) {
      this.drainInProgress = true;

      try {
        return await this.runDrain(limits, wakeSince, attempt, incident);
      } finally {
        this.drainInProgress = false;
      }
    }

    private runDrain(
      limits: HostedLimits,
      wakeSince: number,
      attempt: number,
      incident: number
    ) {
      return Effect.runPromise(
        Effect.gen({ self: this }, function* run() {
          const { keys, hosts } = yield* this.verified;

          const mailbox = yield* this.mailbox(this.env, keys.did, keys.signing);

          const flush = limits.flush(
            keys,
            this.journal,
            mailbox,
            (name) => adapter.desk(this.env, name),
            hosts
          );

          const held = { more: true, retryAt: undefined };

          const result = yield* drainMailbox({ limits, wakeSince }).pipe(
            Effect.raceFirst(limits.exhausted.pipe(Effect.as(held))),
            Effect.raceFirst(mailbox.keepAlive ?? Effect.never),
            Effect.provide([
              this.harness(limits, incident),
              Layer.succeed(AgentKeys, keys),
              Layer.succeed(AgentJournal, this.journal),
              Layer.succeed(AgentMailbox, mailbox),
            ]),
            Effect.tapCause(() =>
              Effect.sync(() => {
                if (attempt >= pauseAfter) {
                  limits.pause(incident);
                }
              })
            ),
            Effect.ensuring(flush)
          );

          return result;
        }).pipe(
          Effect.scoped,
          Effect.tapCause((cause) =>
            Effect.sync(() => {
              const error = Cause.findErrorOption(cause);
              this.meta(
                "diagnostic",
                Option.isSome(error) && Schema.is(HarnessFailure)(error.value)
                  ? error.value.operation
                  : "Defect"
              );
            })
          )
        )
      );
    }

    private async drain(previous: DrainTail): Promise<void> {
      await Promise.allSettled([previous]);

      const wakeSince = activationTime(this.env.AGENT_WAKE_SINCE);
      const config = limitsFor(this.env);

      if (wakeSince === null || config === null) {
        return;
      }

      const generation = this.wakes;
      const now = Effect.runSync(Clock.currentTimeMillis);
      const due = this.nextDrainAt();
      const failures = this.failures();

      const [completed] = this.ctx.storage.sql.exec(
        "SELECT value FROM agent_loop_meta WHERE key='completed'"
      );

      const incident = Number(completed?.value ?? 0);

      if (failures >= pauseAfter) {
        await this.pause(
          hostedLimits(this.ctx.storage.sql, config),
          incident,
          generation
        );

        return;
      }

      if (now < due) {
        await this.ctx.storage.setAlarm(due);

        return;
      }

      const limits = hostedLimits(this.ctx.storage.sql, config);
      const attempt = failures + 1;
      this.meta("failures", String(attempt));
      const recovery = this.reserveDrain(now, retryDelay(attempt));
      await this.ctx.storage.setAlarm(recovery);

      try {
        const { more, retryAt } = await this.execute(
          limits,
          wakeSince,
          attempt,
          incident
        );

        this.meta("failures", "0");
        this.meta("last_drain", "done");
        this.ctx.storage.sql.exec(
          "INSERT INTO agent_loop_meta VALUES ('completed','1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)"
        );

        const finished = Effect.runSync(Clock.currentTimeMillis);

        const next = this.reserveDrain(
          finished,
          limits.available()
            ? drainInterval
            : Math.max(drainInterval, limits.nextDay() - finished)
        );

        if (more || generation !== this.wakes) {
          await this.ctx.storage.setAlarm(next);
        } else if (retryAt === undefined) {
          await this.ctx.storage.deleteAlarm();
        } else {
          await this.ctx.storage.setAlarm(Math.max(next, retryAt));
        }
      } catch {
        const failedAt = Effect.runSync(Clock.currentTimeMillis);
        const retry = this.reserveDrain(failedAt, retryDelay(attempt));
        this.meta("failures", String(attempt));
        this.meta("last_drain", "failed");

        if (attempt >= pauseAfter) {
          limits.pause(incident);

          if (generation === this.wakes) {
            await this.pause(limits, incident, generation);

            return;
          }

          this.meta("failures", String(pauseAfter - 1));
        }

        await this.ctx.storage.setAlarm(retry);
      }
    }

    async wake(): Promise<void> {
      if (
        activationTime(this.env.AGENT_WAKE_SINCE) === null ||
        limitsFor(this.env) === null
      ) {
        throw new HarnessFailure({
          operation: "wake",
          reason: "Missing or invalid hosted configuration",
        });
      }

      this.wakes += 1;
      const due = this.nextDrainAt();

      if (this.failures() >= pauseAfter) {
        this.ctx.storage.sql.exec(
          "DELETE FROM agent_loop_meta WHERE key='paused_since'"
        );
        this.meta("last_drain", "resuming");
        this.meta("failures", String(pauseAfter - 1));
      }

      await this.ctx.storage.setAlarm(
        Math.max(due, Effect.runSync(Clock.currentTimeMillis))
      );
    }

    evidence() {
      return {
        completed: [
          ...this.ctx.storage.sql.exec(
            "SELECT value FROM agent_loop_meta WHERE key='completed'"
          ),
        ],
        diagnostic: [
          ...this.ctx.storage.sql.exec(
            "SELECT value FROM agent_loop_meta WHERE key='diagnostic'"
          ),
        ],
        drain: [
          ...this.ctx.storage.sql.exec(
            "SELECT value FROM agent_loop_meta WHERE key='last_drain'"
          ),
        ],
        journal: [
          ...this.ctx.storage.sql.exec(
            "SELECT request_id, value FROM agent_loop ORDER BY request_id"
          ),
        ],
        submissions: [
          ...this.ctx.storage.sql.exec(
            "SELECT id FROM submissions ORDER BY id"
          ),
        ],
      };
    }
  };
