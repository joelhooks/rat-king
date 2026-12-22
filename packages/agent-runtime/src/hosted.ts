/* oxlint-disable typescript/promise-function-async -- DO RPC, provider streams and upstream storage are Promise boundaries. */
// @effect-diagnostics asyncFunction:off -- Durable Object and upstream SDK adapter.
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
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
  hostedLimits,
  limitsFor,
  pauseAfter,
  retryDelay,
} from "./hosted-limits.ts";
import type { HostedLimits, LimitBindings } from "./hosted-limits.ts";
import { journalSqlite } from "./journal-sqlite.ts";
import {
  AgentJournal,
  AgentKeys,
  AgentMailbox,
  drainMailbox,
} from "./mailbox-loop.ts";
import type { LoopKeys, LoopMailbox } from "./mailbox-loop.ts";
import { ModelAccess, modelGatewayLayer } from "./model-access.ts";
import { originFetch } from "./model-egress.ts";
import { piDurableLayer } from "./pi-durable.ts";
import { AgentHarness, HarnessFailure } from "./port.ts";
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
  incident: number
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

      const fetch = originFetch(baseUrl, outbound, limits.charge, () => {
        limits.disconnected(incident);
      });

      const models = createModels();
      models.setProvider(
        createProvider({
          api: {
            stream: (model, context, options) =>
              provider.stream(model, context, { ...options, fetch }),
            streamSimple: (model, context, options) =>
              provider.streamSimple(model, context, { ...options, fetch }),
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
}

const drainInterval = 60_000;

const activationTime = (value: string | undefined) => {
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
    private tail: Promise<void> = Promise.resolve();
    private wakes = 0;

    private harness(limits: HostedLimits, incident: number) {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS agent_loop (request_id TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );
      const { env, ctx } = this;

      return Layer.unwrap(
        Effect.gen(function* hostedHarness() {
          const storage = yield* Effect.tryPromise({
            catch: () =>
              new HarnessFailure({
                operation: "open",
                reason: "Cannot open hosted storage",
              }),
            try: () => openDurableObjectSqliteStorage(ctx.storage),
          });

          const access = yield* ModelAccess;

          return piDurableLayer(
            storage,
            {
              models: access.models,
              registry: createRegistry(),
              settings: {
                retry: { baseDelayMs: 0, enabled: false, maxRetries: 0 },
                stream: { maxRetries: 0, timeoutMs: 45_000 },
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
          guardedModelLayer(env, adapter.outbound, limits, incident)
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

      const keys = yield* this.keys;

      const hosts = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Array(Schema.String))
      )(this.env.HOSTED_AGENTS);

      const desk = yield* adapter.desk(this.env, config.desk);

      if (hosts.includes(desk)) {
        return yield* new HarnessFailure({
          operation: "configure",
          reason: "Notice desk cannot be hosted",
        });
      }

      yield* keys.resolve(desk, `${desk}#encryption`, "keyAgreement");
      yield* keys.resolve(keys.did, `${keys.did}#atproto`, "authentication");
      yield* keys.resolve(keys.did, `${keys.did}#encryption`, "keyAgreement");

      return { hosts, keys };
    });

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
      this.tail = this.drain(this.tail);

      return this.tail;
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

    private execute(
      limits: HostedLimits,
      wakeSince: number,
      attempt: number,
      incident: number
    ) {
      return Effect.runPromise(
        Effect.gen({ self: this }, function* run() {
          const { keys, hosts } = yield* this.setup;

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
            Effect.tap(() =>
              AgentHarness.use((harness) => harness.finishCompaction())
            ),
            Effect.raceFirst(limits.exhausted.pipe(Effect.as(held))),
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

    private async drain(previous: Promise<void>): Promise<void> {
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
      await Effect.runPromise(this.setup);

      this.wakes += 1;
      const due = this.nextDrainAt();

      if (this.failures() >= pauseAfter) {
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
