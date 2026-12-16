import {
  Clock,
  Config,
  Console,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import { Alerts, RETENTION } from "../../apps/billing-ingress/contracts.ts";
import * as Defs from "../../packages/lexicon/src/defs.ts";
import { SendOutcomes } from "../../packages/mailbox-client/src/index.ts";
import type { SendOutcome } from "../../packages/mailbox-client/src/index.ts";
import {
  loadSettings,
  Settings,
} from "../../packages/ratking-client/src/config.ts";
import { directoryLayer } from "../../packages/ratking-client/src/directory.ts";
import { PayloadJson } from "../../packages/ratking-client/src/payload.ts";
import type { PayloadValue } from "../../packages/ratking-client/src/payload.ts";
import { secretStoreLayer } from "../../packages/ratking-client/src/secrets.ts";
import {
  CredentialSlot,
  secretSource,
  systemdCredential,
} from "../../packages/ratking-client/src/systemd-credentials.ts";
import { RelayFailure } from "./billing-failure.ts";
import { hookMail } from "./hook-alert.ts";
import type { HookRouteValue, HookSettingsValue } from "./hook-config.ts";
import {
  acquireRelayLock,
  durableDirectory,
  noticeAtLeastOnce,
  pacificDay,
} from "./hook-journal.ts";
import {
  HookJournalEntry,
  HookRelay,
  reconcileCopies,
  relayHookAlert,
  reloadEntry,
  StoredJournalJson,
} from "./hook-relay.ts";
import { prepareScript } from "./send.ts";
import { loadStageConfig } from "./stage-config.ts";

const failure = (operation: string) => () => new RelayFailure({ operation });

const JournalJson = Schema.fromJsonString(HookJournalEntry);

export const HOOK_SIGNER = "rat_king_script_hook-alerts_identity";

const pullToken = Effect.fn("Nest.hookPullToken")(function* pullToken() {
  const source = yield* secretSource.pipe(
    Effect.mapError(failure("secret-source"))
  );

  if (source === "agent-secrets") {
    return yield* Config.Redacted("HOOK_PULL_CREDENTIAL");
  }

  const token = yield* Config.schema(
    CredentialSlot,
    "RAT_KING_HOOK_PULL_SLOT"
  ).pipe(
    Effect.flatMap(systemdCredential),
    Effect.mapError(failure("pull-credential"))
  );

  const bearer = Redacted.value(token);

  if (/^[A-Za-z0-9._~+/-]+=*$/u.exec(bearer)?.[0] !== bearer) {
    return yield* new RelayFailure({ operation: "invalid-pull-credential" });
  }

  return token;
});

const httpsOrigin = (origin: string) =>
  Effect.gen(function* parseOrigin() {
    const url = yield* Effect.try({
      catch: failure("invalid-url"),
      try: () => new URL(origin),
    });

    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return yield* new RelayFailure({ operation: "https-origin-required" });
    }

    return url;
  });

const outcomeCode = (outcome: SendOutcome) =>
  SendOutcomes.$match(outcome, {
    Accepted: () => 0,
    NotAttempted: () => 2,
    Rejected: ({ error }) => (error.status === 409 ? 5 : 2),
    Uncertain: () => 3,
  });

const refusalNotice = Effect.fn("Nest.hookRefusalNotice")(
  function* refusalNotice(
    settings: HookSettingsValue,
    route: HookRouteValue,
    identity: string,
    id: string,
    code: number
  ) {
    const {
      client: mailbox,
      from,
      primary,
    } = yield* prepareScript({
      as: identity,
      cc: [],
      to: settings.notify,
    });

    const payload: PayloadValue = {
      body: `Hook ${route.id} refused alert ${id}: the mailbox send to ${route.to} exited ${code}. The relay recorded the refusal as terminal in its journal and will not resend the alert. It acks the alert only after this notice is accepted. Later refusals for this hook today are journaled without another notice. A crash can rarely repeat this notice.`,
      cc: [],
      from,
      kind: "message",
      summary: `hook ${route.id}: alert refused (exit ${code}), recorded terminal`,
      to: primary.name,
    };

    const envelope = yield* mailbox.seal(
      primary.did,
      (thread) => Schema.encodeSync(PayloadJson)({ ...payload, thread }),
      { encrypt: false }
    );

    const outcome = yield* mailbox.send(envelope);

    if (!SendOutcomes.$is("Accepted")(outcome)) {
      return yield* new RelayFailure({
        operation: "refusal-notice-not-accepted",
      });
    }

    return yield* Effect.void;
  }
);

const relayRoute = Effect.fn("Nest.hookRoute")(function* relayRoute(
  settings: HookSettingsValue,
  route: HookRouteValue,
  origin: URL,
  token: Redacted.Redacted
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const identity = settings.identity ?? HOOK_SIGNER;

  const root = yield* fs.realPath(path.resolve(import.meta.dirname, "../.."));

  const canonical = yield* durableDirectory(
    path.join(path.resolve(settings.journal), route.id),
    root
  );

  const journalPath = (id: string) => path.join(canonical, `${id}.json`);
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const authorize = HttpClientRequest.bearerToken(Redacted.value(token));
  const base = `/hooks/${route.id}`;

  const pending = yield* client
    .execute(
      HttpClientRequest.get(new URL(`${base}/pull`, origin).href).pipe(
        authorize
      )
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Alerts)),
      Effect.mapError(failure("pull"))
    );

  const ratking = yield* loadSettings();

  const runtimeContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();

  const withMailbox = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    operation.pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(directoryLayer, secretStoreLayer, FetchHttpClient.layer)
      ),
      Effect.provide(runtimeContext),
      Effect.provideService(Settings, ratking)
    );

  const relay = HookRelay.of({
    ack: (id) =>
      HttpClientRequest.bodyJson(
        HttpClientRequest.post(new URL(`${base}/ack`, origin).href).pipe(
          authorize
        ),
        { ids: [id] }
      ).pipe(
        Effect.flatMap(client.execute),
        Effect.asVoid,
        Effect.mapError(failure("ack"))
      ),
    load: (id) =>
      Effect.gen(function* load() {
        const file = journalPath(id);

        if (!(yield* fs.exists(file))) {
          // oxlint-disable-next-line unicorn/no-useless-undefined -- The journal contract returns undefined, not void, for absence.
          return yield* Effect.succeed<undefined>(undefined);
        }

        const stored = yield* fs
          .readFileString(file)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredJournalJson)));

        if (
          stored.alert.id !== id ||
          stored.deliveries[0]?.role !== "to" ||
          stored.deliveries[0].sealed.to !== route.to
        ) {
          return yield* new RelayFailure({
            operation: "journal-identity-mismatch",
          });
        }

        const entry = reloadEntry(stored);

        if (entry === undefined) {
          yield* Console.error(
            `hook relay ${route.id}: alert ${id} was journaled before redaction with its primary recorded as pending; resealing`
          );

          // oxlint-disable-next-line unicorn/no-useless-undefined -- The journal contract returns undefined, not void, to force a fresh seal.
          return yield* Effect.succeed<undefined>(undefined);
        }

        return reconcileCopies(entry, route.cc ?? []);
      }).pipe(Effect.mapError(failure("journal-load"))),
    notice: (id, code) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          noticeAtLeastOnce(canonical, pacificDay(now), () =>
            withMailbox(refusalNotice(settings, route, identity, id, code))
          )
        ),
        Effect.flatMap((sent) =>
          Console.error(
            sent
              ? `hook relay ${route.id}: alert ${id} refusal notice sent to ${settings.notify}`
              : `hook relay ${route.id}: refusal notice for hook ${route.id} already sent today (this alert ${id} not noticed separately)`
          )
        ),
        Effect.provide(runtimeContext),
        Effect.mapError(failure("refusal-notice"))
      ),
    refused: (_id, to, code) =>
      Console.error(
        `hook relay ${route.id}: send to ${to} exit ${code}; ${to === route.to ? "refused, recorded" : "copy refused, recorded"}`
      ),
    save: (entry) =>
      Effect.scoped(
        Effect.gen(function* save() {
          const file = journalPath(entry.alert.id);
          const temp = `${file}.tmp`;
          const handle = yield* fs.open(temp, { flag: "w", mode: 0o600 });
          const text = yield* Schema.encodeEffect(JournalJson)(entry);
          yield* handle.writeAll(new TextEncoder().encode(text));
          yield* handle.sync;
          yield* fs.rename(temp, file);
          const parent = yield* fs.open(canonical, { flag: "r" });
          yield* parent.sync;
        })
      ).pipe(Effect.mapError(failure("journal-save"))),
    seal: (alert) =>
      withMailbox(
        Effect.gen(function* seal() {
          const mail = hookMail(route, alert);

          const {
            client: mailbox,
            from,
            primary,
            targets,
          } = yield* prepareScript({ as: identity, cc: mail.cc, to: mail.to });

          if (
            targets.some(
              (target) =>
                !target.document.keyAgreement.includes(
                  `${target.did}#encryption`
                )
            )
          ) {
            return yield* new RelayFailure({
              operation: "seal-encrypted-recipient-key-required",
            });
          }

          let json: string | undefined;

          const encodeForId = (id: string) => {
            if (json === undefined) {
              const payload: PayloadValue = {
                body: mail.body,
                cc: targets.slice(1).map((target) => target.name),
                from,
                kind: "message",
                summary: mail.summary,
                thread: id,
                to: primary.name,
              };

              if (!mail.wake) {
                Object.assign(payload, { quiet: true });
              }

              json = Schema.encodeSync(PayloadJson)(payload);
            }

            return json;
          };

          const deliveries = [];

          for (const [index, target] of targets.entries()) {
            const envelope = yield* mailbox.seal(target.did, encodeForId, {
              encrypt: true,
            });

            deliveries.push({
              role: index === 0 ? ("to" as const) : ("cc" as const),
              sealed: {
                envelope: yield* Schema.encodeEffect(Defs.EncryptedEnvelope)(
                  envelope
                ),
                messageId: envelope.aad.messageId,
                to: target.name,
              },
            });
          }

          return { deliveries, wake: mail.wake };
        })
      ).pipe(Effect.mapError(failure("seal"))),
    send: (sealed, intent) =>
      withMailbox(
        Effect.gen(function* send() {
          const { client: mailbox } = yield* prepareScript({
            as: identity,
            cc: [],
            to: sealed.to,
          });

          const envelope = yield* Schema.decodeEffect(Defs.EncryptedEnvelope)(
            sealed.envelope
          );

          return outcomeCode(yield* mailbox.send(envelope, intent));
        })
      ).pipe(
        Effect.match({
          onFailure: (error) =>
            Predicate.isTagged(error, "Uncertain") ? 3 : 2,
          onSuccess: (code) => code,
        })
      ),
  });

  const outcomes = yield* Effect.forEach(
    pending,
    (alert) =>
      relayHookAlert(alert).pipe(
        Effect.provideService(HookRelay, relay),
        Effect.tap((outcome) =>
          outcome === "refused"
            ? Console.error(`hook relay ${route.id}: alert ${alert.id} acked`)
            : Effect.void
        )
      ),
    { concurrency: 1 }
  );

  const now = yield* Clock.currentTimeMillis;

  for (const name of yield* fs.readDirectory(canonical)) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) {
      continue;
    }

    const file = path.join(canonical, name);

    const entry = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredJournalJson)));

    if (entry.alert.receivedAt + RETENTION + 86_400_000 < now) {
      yield* fs.remove(file);
    }
  }

  if (outcomes.includes("refused")) {
    return 2;
  }

  return outcomes.includes("retry") ? 3 : 0;
});

const passCode = (codes: readonly number[]) => {
  if (codes.includes(2)) {
    return 2;
  }

  return codes.includes(3) ? 3 : 0;
};

export const hookCommand = Effect.fn("Nest.hook-relay")(function* hookCommand(
  argv: readonly string[]
) {
  if (argv.length > 0) {
    yield* Console.error(
      "Usage: nest hook-relay (hooks come from the stage file's hooks section)"
    );
    process.exitCode = 2;

    return;
  }

  const codes = yield* Effect.gen(function* run() {
    const config = yield* loadStageConfig;
    const settings = config.hooks;

    if (settings === undefined) {
      return yield* new RelayFailure({ operation: "hooks-not-configured" });
    }

    const origin = yield* httpsOrigin(settings.origin);
    const token = yield* pullToken();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const journal = yield* durableDirectory(
      path.resolve(settings.journal),
      yield* fs.realPath(path.resolve(import.meta.dirname, "../.."))
    );

    yield* acquireRelayLock(journal);

    return yield* Effect.forEach(
      settings.routes,
      (route) =>
        relayRoute(settings, route, origin, token).pipe(
          Effect.tapError((error) =>
            Console.error(
              `hook relay ${route.id}: pass failed (${"operation" in error ? error.operation : error._tag}); journal retained`
            )
          ),
          Effect.orElseSucceed(() => 2)
        ),
      { concurrency: 1 }
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.tapError((error) =>
      Console.error(
        `hook relay: not started (${"operation" in error ? error.operation : error._tag})`
      )
    ),
    Effect.orElseSucceed(() => [2])
  );

  const result = passCode(codes);

  if (result !== 0) {
    yield* Console.error(
      `hook relay: incomplete pass (exit ${result}); journal retained, no failed send acked`
    );
  }

  process.exitCode = result;
});
