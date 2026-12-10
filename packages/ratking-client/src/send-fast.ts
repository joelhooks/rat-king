import type * as Defs from "@rat-king/lexicon/defs";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import { Transport } from "@rat-king/lexicon/transport";
import type { Request as XrpcRequest } from "@rat-king/lexicon/transport";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { MailboxClientError } from "@rat-king/mailbox-client/error";
import { Identity } from "@rat-king/mailbox-client/identity";
import type { RuntimeIdentity } from "@rat-king/mailbox-client/identity";
import {
  PayloadJson,
  SUMMARY_MAX,
  wakeIntent,
} from "@rat-king/mailbox-client/payload";
import type { KindValue, PayloadValue } from "@rat-king/mailbox-client/payload";
import {
  ownIdentity,
  prepareSender,
  SendOutcomes,
} from "@rat-king/mailbox-client/sender";
import type {
  PeerDocument,
  SendOutcome,
} from "@rat-king/mailbox-client/sender";
import { transportLayer } from "@rat-king/mailbox-client/transport";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { forEach } from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ccLint, ccRefusal, fyiHint } from "./cc-lint.ts";
import { Settings } from "./config.ts";
import { closestName } from "./directory-view.ts";
import { Directory } from "./directory.ts";
import type { Resolved } from "./directory.ts";
import { quietAsk, reasonOf } from "./errors.ts";
import { ensureIdentity, signerSelection } from "./identity.ts";
import { Issuer } from "./issuer.ts";
import {
  AgentName,
  canonicalName,
  didFor,
  isReserved,
  scriptSecretName,
} from "./name.ts";
import { presenceLine, PresenceTimeout } from "./presence.ts";
import type { PresenceValue } from "./presence.ts";
import { listRoles, resolveRecipient } from "./roles.ts";
import type { Route } from "./roles.ts";
import { locateIdentitySecret, SecretStore } from "./secrets.ts";
import {
  ADMISSION_TRIES,
  AdmissionBackoff,
  guardSecret,
  NotDelivered,
  recipientLevels,
} from "./send-types.ts";
import type {
  Admitted,
  Attached,
  Delivered,
  NotDeliveredCode,
  RecipientWarnings,
} from "./send-types.ts";
import {
  deskOnRecord,
  isThreadName,
  standingOf,
  stillMinting,
  T3_RELAY_RENDER,
  undeliverableReason,
} from "./t3-enrollment.ts";
import type { Standing } from "./t3-enrollment.ts";

const ROUTE_MS = "3 seconds";

type Target = Omit<Resolved, "document"> & {
  readonly document?: PeerDocument;
  readonly resolvedTo?: string;
};

interface OwnSender {
  readonly did: string;
  readonly identity: RuntimeIdentity;
  readonly name: string;
}

export interface FastSendOptions {
  readonly allowSecret?: boolean;
  readonly cc?: readonly string[];
  readonly ccOnPurpose?: boolean;
  readonly critical?: boolean;
  readonly encrypt?: boolean;
  readonly kind?: KindValue;
  readonly quiet?: true;
  readonly summary?: string;
  readonly thread?: string;
}

const refused = (code: typeof NotDeliveredCode.Type) => (reason: string) =>
  new NotDelivered({ code, reason });

const t3Refusal = (row: string, standing: Standing) => {
  const failure = refused("T3Undeliverable")(
    undeliverableReason(row, standing)
  );

  return Option.match(deskOnRecord(standing), {
    onNone: () => failure,
    onSome: (desk) =>
      new NotDelivered({
        code: failure.code,
        desk,
        reason: failure.reason,
      }),
  });
};

const targetRow = (target: Target) => target.resolvedTo ?? target.name;

const routed = <I extends object>(intent: I, target: Target) =>
  target.resolvedTo === undefined
    ? intent
    : { ...intent, resolvedFrom: target.name };

const oneLineSummary = (text: string) =>
  text.replaceAll(/\s+/gu, " ").trim().slice(0, SUMMARY_MAX);

const notRegistered = (failure: MailboxClientError) =>
  failure.status === 404 && failure.error === "NotRegistered";

const absent = (failure: { readonly _tag: string }) =>
  Schema.is(MailboxClientError)(failure) && failure.status === 404;

const transient = (failure: { readonly _tag: string }) =>
  HttpClientError.isHttpClientError(failure) ||
  Predicate.isTagged(failure, "TimeoutError") ||
  (Schema.is(MailboxClientError)(failure) &&
    failure.error !== "InvalidPeerDocument" &&
    (failure.error === "MailboxUnavailable" ||
      failure.status === 429 ||
      failure.status === undefined ||
      failure.status >= 500));

const lookupCause = (failure: { readonly _tag: string }) =>
  Schema.is(MailboxClientError)(failure) && failure.status !== undefined
    ? `${reasonOf(failure)} (HTTP ${failure.status})`
    : reasonOf(failure);

const lookupFault = (
  row: string,
  found: Standing,
  failure: { readonly _tag: string },
  now: number
) => {
  if (absent(failure) && stillMinting(found, now)) {
    return refused("T3LookupUnavailable")(
      `${row} was enrolled under 2 minutes ago and is still minting; nothing was sent`
    );
  }

  if (absent(failure)) {
    return t3Refusal(row, found);
  }

  return transient(failure)
    ? refused("T3LookupUnavailable")(
        `Could not check whether ${row} exists: ${lookupCause(failure)}; nothing was sent`
      )
    : refused("T3LookupRefused")(
        `The lookup of ${row} failed: ${lookupCause(failure)}; nothing was sent`
      );
};

const admissionOf = (
  target: Pick<Target, "did" | "name" | "resolvedTo">,
  id: string,
  receipt: Defs.ReceiptValue
): Admitted => {
  const admitted: Admitted = {
    did: target.did,
    id,
    seq: receipt.seq,
    to: target.name,
  };

  if (target.resolvedTo !== undefined) {
    Object.assign(admitted, { resolvedTo: target.resolvedTo });
  }

  if (receipt.delegated !== undefined) {
    Object.assign(admitted, { delegated: receipt.delegated });
  }

  return admitted;
};

export const attachSender = Effect.fn("RatKingFast.attach")(
  function* attachSender(requested: string) {
    const settings = yield* Settings;

    const directory = yield* Directory;

    const store = yield* SecretStore;

    const name = canonicalName(settings.reserved, requested);

    const selection = yield* signerSelection(name).pipe(
      Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
    );

    if (selection.required) {
      if (Option.isNone(selection.fd)) {
        return yield* refused("NoIdentity")(
          `This machine holds no key for ${name} (secret desk-signer)`
        );
      }

      const identity = yield* ensureIdentity(name, undefined, true).pipe(
        Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
      );

      return {
        attached: {
          did: identity.did,
          name,
          secret: "desk-signer",
        } satisfies Attached,
        own: { did: identity.did, identity, name } satisfies OwnSender,
      };
    }

    const { held, secret } = yield* locateIdentitySecret(name).pipe(
      Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
    );

    if (!held) {
      return yield* refused("NoIdentity")(
        `This machine holds no key for ${name} (secret ${secret})`
      );
    }

    const [rawSecret, known] = yield* Effect.all(
      [
        store
          .lease(secret)
          .pipe(
            Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
          ),
        directory.resolve(name).pipe(Effect.option),
      ],
      { concurrency: "unbounded" }
    );

    const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(Identity))(
      Redacted.value(rawSecret)
    ).pipe(
      Effect.mapError(() =>
        refused("NoIdentity")("Identity secret is malformed")
      )
    );

    if (
      secret === scriptSecretName(name) &&
      decoded.did !== didFor(settings.didTemplate, settings.reserved, name)
    ) {
      return yield* refused("NoIdentity")(
        `Script identity does not belong to ${name}; keys not used`
      );
    }

    const boundDid =
      settings.reserved[name]?.did ??
      Option.getOrUndefined(known.pipe(Option.map((entry) => entry.did)));

    if (boundDid !== undefined && boundDid !== decoded.did) {
      return yield* refused("NoIdentity")(
        `Name ${name} is bound to another identity; keys not used`
      );
    }

    const identity =
      boundDid === decoded.did || isReserved(settings.reserved, name)
        ? decoded
        : yield* ensureIdentity(name, undefined, true).pipe(
            Effect.mapError((error) => refused("NoIdentity")(reasonOf(error)))
          );

    return {
      attached: { did: identity.did, name, secret } satisfies Attached,
      own: { did: identity.did, identity, name } satisfies OwnSender,
    };
  }
);

export const sendTextFast = Effect.fn("RatKingFast.send")(
  function* sendTextFast(
    own: OwnSender,
    to: string,
    body: string,
    options: FastSendOptions
  ) {
    const settings = yield* Settings;

    const directory = yield* Directory;

    const fs = yield* FileSystem.FileSystem;

    const path = yield* Path.Path;

    const http = yield* HttpClient.HttpClient;

    const store = yield* SecretStore;

    const issuer = yield* Issuer;

    yield* guardSecret("send", to, body, options);

    if (options.quiet === true && options.kind === "ask") {
      return yield* quietAsk();
    }

    const services = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | Settings
        | Directory
        | FileSystem.FileSystem
        | Path.Path
        | SecretStore
        | Issuer
      >
    ) =>
      effect.pipe(
        Effect.provideService(Settings, settings),
        Effect.provideService(Directory, directory),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(SecretStore, store),
        Effect.provideService(Issuer, issuer)
      );

    const issuerCall = (identity: RuntimeIdentity) => (request: XrpcRequest) =>
      Transport.use((transport) => transport.request(request)).pipe(
        Effect.provide(
          transportLayer(
            settings.endpoint,
            `${settings.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
            identity
          )
        ),
        Effect.provideService(HttpClient.HttpClient, http)
      );

    const lookup = Effect.fn("RatKingFast.lookup")(function* lookup(
      identity: RuntimeIdentity,
      did: string
    ) {
      return yield* Effect.gen(function* fetchDocument() {
        const client = yield* prepareSender({
          endpoint: settings.endpoint,
          own: yield* ownIdentity(identity),
          peers: [],
          serviceDid: settings.serviceDid,
        });

        return yield* client.refresh(did, "send");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HttpClient.HttpClient, http),
        Deadline.timeoutOrElse({
          duration: ROUTE_MS,
          orElse: () =>
            Effect.fail(
              new MailboxClientError({ reason: "Peer directory timed out" })
            ),
        })
      );
    });

    const unknownRecipient = Effect.fn("RatKingFast.unknownRecipient")(
      function* unknownRecipient(identity: RuntimeIdentity, name: string) {
        const retired = yield* directory.retired;

        const successor = retired[name]?.successor;

        const candidates = Object.keys(settings.reserved);

        if (successor === undefined) {
          const roles = listRoles(issuerCall(identity)).pipe(
            Effect.tap((entries) =>
              Effect.sync(() => {
                candidates.push(
                  ...entries
                    .filter(({ target }) => retired[target] === undefined)
                    .map(({ name: role }) => role)
                );
              })
            ),
            Effect.ignore
          );

          const rows = Effect.gen(function* readLiveNames() {
            let cursor: string | undefined;

            const cursors = new Set<string>();

            for (;;) {
              const params = { limit: 100, status: "live" };

              if (cursor !== undefined) {
                Object.assign(params, { cursor });
              }

              const response = yield* issuerCall(identity)({
                input: undefined,
                method: "GET",
                nsid: ListNames.Method.nsid,
                params,
              });

              if (response.status !== 200) {
                return;
              }

              const output = yield* Schema.decodeUnknownEffect(
                ListNames.Output
              )(response.body);

              candidates.push(
                ...output.names
                  .filter(
                    (entry) => entry.status === "live" && entry.name !== name
                  )
                  .map((entry) => entry.name)
              );

              if (output.cursor === undefined || cursors.has(output.cursor)) {
                return;
              }

              cursors.add(output.cursor);

              ({ cursor } = output);
            }
          }).pipe(Effect.ignore);

          yield* Effect.all([roles, rows], { concurrency: "unbounded" }).pipe(
            Deadline.timeout(ROUTE_MS),
            Effect.ignore
          );
        }

        const suggestion =
          successor ??
          closestName(
            name,
            candidates.filter(
              (candidate) =>
                candidate !== name && retired[candidate] === undefined
            )
          );

        return `${name} is not registered${suggestion === undefined ? "." : `; did you mean ${suggestion}?`} Nothing was sent to it.`;
      }
    );

    const resolveRow = Effect.fn("RatKingFast.resolveRow")(function* resolveRow(
      identity: RuntimeIdentity,
      row: string,
      requested: string,
      routedDid: string | undefined,
      copy: boolean,
      gate: {
        readonly unchecked: () => boolean;
        readonly warn: Effect.Effect<void>;
      }
    ): Effect.fn.Return<Target, NotDelivered> {
      const standing = isThreadName(row)
        ? Option.some(
            yield* standingOf(row).pipe(
              services,
              Effect.mapError((failure) =>
                refused("T3SeatUnreadable")(
                  `${reasonOf(failure)}; nothing was sent`
                )
              )
            )
          )
        : Option.none<Standing>();

      const gone = standing.pipe(
        Option.filter((found) => Predicate.isTagged(found, "Gone"))
      );

      if (Option.isSome(gone)) {
        return yield* t3Refusal(row, gone.value);
      }

      if (!Schema.is(AgentName)(row)) {
        return yield* refused("UnknownName")(
          `${requested} is not a valid Rat King name`
        );
      }

      const local = yield* directory.resolve(row).pipe(Effect.option);

      if (Option.isSome(local)) {
        return local.value;
      }

      const did =
        routedDid ?? didFor(settings.didTemplate, settings.reserved, row);

      if (gate.unchecked() && Option.isNone(standing)) {
        return { did, name: row };
      }

      const document = yield* lookup(identity, did).pipe(Effect.result);

      if (Result.isSuccess(document)) {
        yield* directory.record(row, document.success).pipe(Effect.ignore);

        return { did, document: document.success, name: row };
      }

      if (document.failure.error === "Retired") {
        return yield* refused("Retired")(document.failure.reason);
      }

      if (Option.isSome(standing)) {
        const now = yield* Clock.currentTimeMillis;

        return yield* lookupFault(row, standing.value, document.failure, now);
      }

      if (notRegistered(document.failure)) {
        if (copy) {
          return yield* refused("UnknownName")(
            `${requested} is not registered`
          );
        }

        return yield* refused("UnknownName")(
          yield* unknownRecipient(identity, requested)
        );
      }

      yield* gate.warn;

      return { did, name: row };
    });

    const optionalCopy = (
      skip: boolean,
      name: string,
      failure: NotDelivered
    ) =>
      skip
        ? Effect.logWarning(
            "T3 copy skipped: recipient could not be resolved",
            { name }
          ).pipe(Effect.as(Option.none<Target>()))
        : Effect.fail(failure);

    const resolveTarget = Effect.fn("RatKingFast.resolveTarget")(
      function* resolveTarget(
        identity: RuntimeIdentity,
        name: string,
        copy: boolean,
        gate: Parameters<typeof resolveRow>[5]
      ) {
        const route = yield* resolveRecipient(issuerCall(identity), name).pipe(
          Deadline.timeoutOrElse({
            duration: ROUTE_MS,
            orElse: () => Effect.succeed(Option.none<Route>()),
          }),
          Effect.mapError((refusal) => refused(refusal.code)(refusal.reason)),
          Effect.result
        );

        if (Result.isFailure(route)) {
          return yield* optionalCopy(
            copy && isThreadName(name),
            name,
            route.failure
          );
        }

        const forwarded = route.success.pipe(
          Option.filter((item) => item.chain.length > 1)
        );

        const row = Option.match(forwarded, {
          onNone: () => name,
          onSome: (destination) => destination.name,
        });

        const did = Option.getOrUndefined(
          Option.flatMapNullishOr(route.success, (item) => item.did)
        );

        const resolved = yield* resolveRow(
          identity,
          row,
          name,
          did,
          copy,
          gate
        ).pipe(Effect.result);

        if (Result.isFailure(resolved)) {
          if (copy && resolved.failure.code === "UnknownName") {
            yield* Effect.logWarning(`CC skipped: ${resolved.failure.reason}`);

            return Option.none<Target>();
          }

          return yield* optionalCopy(
            copy && isThreadName(row),
            name,
            resolved.failure
          );
        }

        const found = resolved.success;

        return Option.some(
          Option.isSome(forwarded) ? { ...found, name, resolvedTo: row } : found
        );
      }
    );

    const names = [
      ...new Set(
        [to, ...(options.cc ?? [])].map((name) =>
          canonicalName(settings.reserved, name)
        )
      ),
    ];

    const targets: Target[] = [];

    const droppedCc: string[] = [];

    const encrypt = options.encrypt ?? settings.encrypt;

    let warned = false;

    const warn = Effect.gen(function* warnOnce() {
      if (!warned) {
        warned = true;

        yield* Effect.logWarning(
          "Recipient directory check unavailable; continuing where possible with existing routing and keys"
        );
      }
    });

    const makeEncoder = (
      primaryTarget: Target,
      deliverable: readonly Target[]
    ) => {
      let json = Option.none<string>();

      return (id: string) => {
        if (Option.isSome(json)) {
          return json.value;
        }

        const payload: PayloadValue = {
          body,
          cc: deliverable.slice(1).map(targetRow),
          from: own.name,
          thread: options.thread ?? id,
          to: targetRow(primaryTarget),
        };

        if (options.quiet === true) {
          Object.assign(payload, { quiet: true });
        }

        if (options.kind !== undefined) {
          Object.assign(payload, { kind: options.kind });
        }

        const summary = oneLineSummary(options.summary ?? "");

        if (summary !== "") {
          Object.assign(payload, { summary });
        }

        const text = Schema.encodeSync(PayloadJson)(payload);

        json = Option.some(text);

        return text;
      };
    };

    interface Presealed {
      readonly client: Effect.Success<ReturnType<typeof prepareSender>>;
      readonly envelope: Defs.EncryptedEnvelopeValue;
      readonly target: Resolved;
    }

    const resolveSingleDirect = Effect.fn("RatKingFast.resolveSingleDirect")(
      function* resolveSingleDirect(singleName: string) {
        const routeEffect = resolveRecipient(
          issuerCall(own.identity),
          singleName
        ).pipe(
          Deadline.timeoutOrElse({
            duration: ROUTE_MS,
            orElse: () => Effect.succeed(Option.none<Route>()),
          }),
          Effect.mapError((refusal) => refused(refusal.code)(refusal.reason)),
          Effect.result
        );

        const presealEffect = Effect.gen(function* presealLocal() {
          const local = yield* directory
            .resolve(singleName)
            .pipe(Effect.option);

          if (Option.isNone(local) || local.value.did === own.did) {
            return null;
          }

          const ownHandle = yield* ownIdentity(own.identity);

          const client = yield* prepareSender({
            endpoint: settings.endpoint,
            own: ownHandle,
            peers: [local.value.document],
            serviceDid: settings.serviceDid,
          });

          const envelope = yield* client.seal(
            local.value.did,
            makeEncoder(local.value, [local.value]),
            { encrypt }
          );

          return {
            client,
            envelope,
            target: local.value,
          } satisfies Presealed;
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.orElseSucceed((): Presealed | null => null)
        );

        const [route, pre] = yield* Effect.all([routeEffect, presealEffect], {
          concurrency: "unbounded",
        });

        if (Result.isFailure(route)) {
          return yield* route.failure;
        }

        const forwarded = route.success.pipe(
          Option.filter((item) => item.chain.length > 1)
        );

        if (Option.isNone(forwarded) && pre !== null) {
          return {
            presealed: pre,
            resolvedTargets: [
              {
                copy: false,
                name: singleName,
                resolved: Option.some<Target>(pre.target),
              },
            ],
          };
        }

        const row = Option.match(forwarded, {
          onNone: () => singleName,
          onSome: (destination) => destination.name,
        });

        const did = Option.getOrUndefined(
          Option.flatMapNullishOr(route.success, (item) => item.did)
        );

        const found = yield* resolveRow(
          own.identity,
          row,
          singleName,
          did,
          false,
          { unchecked: () => warned, warn }
        );

        return {
          presealed: null,
          resolvedTargets: [
            {
              copy: false,
              name: singleName,
              resolved: Option.some<Target>(
                Option.isSome(forwarded)
                  ? { ...found, name: singleName, resolvedTo: row }
                  : found
              ),
            },
          ],
        };
      }
    );

    const singleName = names.length === 1 ? names[0] : undefined;

    const { presealed, resolvedTargets } =
      singleName !== undefined &&
      !isThreadName(singleName) &&
      Schema.is(AgentName)(singleName)
        ? yield* resolveSingleDirect(singleName)
        : {
            presealed: null,
            resolvedTargets: yield* forEach(
              names,
              (name, index) =>
                resolveTarget(own.identity, name, index !== 0, {
                  unchecked: () => warned,
                  warn,
                }).pipe(
                  Effect.map((resolved) => ({
                    copy: index !== 0,
                    name,
                    resolved,
                  }))
                ),
              { concurrency: 4 }
            ),
          };

    for (const { copy, name, resolved } of resolvedTargets) {
      if (Option.isNone(resolved)) {
        if (copy) {
          droppedCc.push(name);
        }

        continue;
      }

      const target = resolved.value;

      if (target.did === own.did) {
        return yield* refused("Self")(
          "Cannot message this Pi's own name, including cc"
        );
      }

      if (encrypt && target.document === undefined) {
        const reason = `No trusted encryption key for ${target.name}; cannot send encrypted mail`;

        if (!copy) {
          return yield* refused("NotAttempted")(`${reason}. Nothing was sent.`);
        }

        yield* Effect.logWarning(`CC skipped: ${reason}`);

        droppedCc.push(name);

        continue;
      }

      if (!targets.some((known) => known.did === target.did)) {
        targets.push(target);
      }
    }

    const [primary] = targets;

    if (primary === undefined) {
      return yield* refused("NotAttempted")("No recipient");
    }

    const addressed = ccLint({
      body: Option.some(body),
      ccOnPurpose: options.ccOnPurpose,
      kind: options.kind,
      names: targets.map((target) => target.name),
      summary: options.summary,
    });

    if (Option.isSome(addressed)) {
      return yield* new NotDelivered({
        addressed: addressed.value,
        code: "AskAimedAtCc",
        reason: ccRefusal(addressed.value),
      });
    }

    const accepted: Admitted[] = [];

    const warningsOf = (): RecipientWarnings => {
      const warnings = {};

      if (warned) {
        Object.assign(warnings, { directoryUnchecked: true });
      }

      if (droppedCc.length > 0) {
        Object.assign(warnings, { droppedCc });
      }

      return warnings;
    };

    const checkT3Relays = Effect.fn("RatKingFast.checkT3Relays")(
      function* checkT3Relays(
        presenceOf: (
          did: string
        ) => Effect.Effect<PresenceValue, MailboxClientError>
      ) {
        const deliverable: Target[] = [];

        for (const target of targets) {
          const name = target.resolvedTo ?? target.name;

          if (!isThreadName(name)) {
            deliverable.push(target);

            continue;
          }

          const presence = yield* presenceOf(target.did).pipe(Effect.result);

          if (Result.isFailure(presence)) {
            if (target !== primary) {
              yield* Effect.logWarning(
                "Could not check the T3 relay for a copy; copy skipped",
                { name }
              );

              droppedCc.push(target.name);

              continue;
            }

            return yield* refused("T3LookupUnavailable")(
              `Could not check the live relay for ${name}: ${lookupCause(presence.failure)}; nothing was sent`
            );
          }

          const current = presence.success;

          if (current.held && current.renders === undefined) {
            yield* Effect.logWarning(
              "T3 relay capability unavailable on this mailbox version",
              { name }
            );

            deliverable.push(target);

            continue;
          }

          if (
            !current.held ||
            current.renders?.includes(T3_RELAY_RENDER) !== true
          ) {
            if (target !== primary) {
              yield* Effect.logWarning("T3 copy skipped: no live relay", {
                name,
              });

              droppedCc.push(target.name);

              continue;
            }

            const standing = yield* standingOf(name).pipe(
              services,
              Effect.option
            );

            const desk = standing.pipe(Option.flatMap(deskOnRecord));

            const reason = `T3Undeliverable: ${name} has no live T3 relay`;

            return yield* Option.match(desk, {
              onNone: () =>
                refused("T3Undeliverable")(
                  `${reason}; its desk is not known on this host`
                ),
              onSome: (deskName) =>
                new NotDelivered({
                  code: "T3Undeliverable",
                  desk: deskName,
                  reason: `${reason}; its desk is ${deskName}`,
                }),
            });
          }

          deliverable.push(target);
        }

        return deliverable;
      }
    );

    const sealAll = (
      client: Effect.Success<ReturnType<typeof prepareSender>>,
      deliverable: readonly Target[]
    ) =>
      Effect.gen(function* sealDeliverable() {
        if (presealed !== null) {
          return [presealed.envelope];
        }

        const encodeForId = makeEncoder(primary, deliverable);

        const envelopes: Defs.EncryptedEnvelopeValue[] = [];

        for (const target of deliverable) {
          envelopes.push(
            yield* client.seal(target.did, encodeForId, { encrypt })
          );
        }

        return envelopes;
      });

    return yield* Effect.gen(function* sealAndSend() {
      const client =
        presealed === null
          ? yield* prepareSender({
              endpoint: settings.endpoint,
              own: yield* ownIdentity(own.identity),
              peers: targets.flatMap((target) =>
                target.document === undefined ? [] : [target.document]
              ),
              serviceDid: settings.serviceDid,
            })
          : presealed.client;

      const deliverable =
        presealed === null ? yield* checkT3Relays(client.presence) : targets;

      const envelopes = yield* sealAll(client, deliverable);

      for (const envelope of envelopes) {
        const target = deliverable.find(
          (entry) => entry.did === envelope.aad.recipientDid
        );

        if (target === undefined) {
          return yield* refused("NotAttempted")("Missing sealed recipient");
        }

        const intent = routed(
          wakeIntent(
            options.kind,
            target.name === primary.name,
            options.quiet,
            false,
            false
          ),
          target
        );

        if (options.critical !== undefined) {
          Object.assign(intent, { critical: options.critical });
        }

        const holderFence = (outcome: SendOutcome) =>
          Effect.gen(function* adoptHolder() {
            if (
              !(
                SendOutcomes.$is("Rejected")(outcome) &&
                outcome.error.error === "LeaseMismatch"
              )
            ) {
              return outcome;
            }

            const resolved = yield* client
              .resolveLease(own.did)
              .pipe(Effect.option);

            return Option.isNone(resolved)
              ? outcome
              : yield* client.send(envelope, {
                  ...intent,
                  fence: {
                    did: own.did,
                    generation: resolved.value.generation,
                    leaseId: resolved.value.leaseId,
                  },
                });
          });

        const attempt = (count: number): Effect.Effect<SendOutcome> =>
          client.send(envelope, intent).pipe(
            Effect.flatMap(holderFence),
            Effect.flatMap((outcome) =>
              (SendOutcomes.$is("Uncertain")(outcome) ||
                (SendOutcomes.$is("Rejected")(outcome) &&
                  outcome.error.error === "LeaseMismatch")) &&
              count < ADMISSION_TRIES
                ? Effect.gen(function* retryAdmission() {
                    const delay = yield* AdmissionBackoff;

                    const pause = delay(count);

                    if (
                      !(yield* Deadline.canAttempt(
                        Deadline.REQUEST_MS,
                        Duration.toMillis(pause)
                      ))
                    ) {
                      return outcome;
                    }

                    yield* Effect.sleep(pause);

                    if (!(yield* Deadline.canAttempt(Deadline.REQUEST_MS))) {
                      return outcome;
                    }

                    return yield* attempt(count + 1);
                  })
                : Effect.succeed(outcome)
            )
          );

        const outcome = yield* attempt(1);

        if (
          SendOutcomes.$is("Rejected")(outcome) &&
          notRegistered(outcome.error)
        ) {
          if (target === primary) {
            return yield* refused("UnknownName")(
              yield* unknownRecipient(own.identity, target.name)
            );
          }

          yield* Effect.logWarning(
            `CC refused at admission: ${targetRow(target)} is not registered`
          );

          droppedCc.push(target.name);

          continue;
        }

        const delivered = yield* SendOutcomes.$match(outcome, {
          Accepted: ({ receipt }) =>
            Effect.succeed(
              admissionOf(target, envelope.aad.messageId, receipt)
            ),
          NotAttempted: ({ reason }) =>
            Effect.fail(refused("NotAttempted")(reason)),
          Rejected: ({ error }) =>
            Effect.fail(
              error.error === "Retired"
                ? refused("Retired")(error.reason)
                : refused("Rejected")(
                    `${error.error ?? "Rejected"} (${error.status ?? "4xx"}): ${error.reason}`
                  )
            ),
          Uncertain: ({ error }) =>
            Effect.fail(
              refused("Uncertain")(
                `Admission not confirmed before the retry limit or caller deadline: ${error.reason}`
              )
            ),
        });

        accepted.push(delivered);
      }

      const [admitted] = accepted;

      if (admitted === undefined) {
        return yield* refused("NotAttempted")("No delivery");
      }

      const now = yield* Clock.currentTimeMillis;

      const presenceTimeout = yield* PresenceTimeout;

      const presence = yield* client.presence(admitted.did).pipe(
        Effect.map((value): PresenceValue => value),
        Deadline.timeoutOption(presenceTimeout),
        Effect.orElseSucceed(() => Option.none<PresenceValue>()),
        Effect.catchCause(() => Effect.succeed(Option.none<PresenceValue>()))
      );

      const line = presence.pipe(
        Option.flatMap((value) => presenceLine(value, now))
      );

      const recipients = recipientLevels(
        primary.name,
        accepted.slice(1).map((target) => target.to),
        options.kind ?? "message",
        options.quiet
      );

      const warnings = warningsOf();

      const base: Delivered = Option.match(line, {
        onNone: () => ({ ...admitted, ...warnings, recipients }),
        onSome: (text) => ({
          ...admitted,
          ...warnings,
          presence: text,
          recipients,
        }),
      });

      const summary = oneLineSummary(options.summary ?? "");

      const hint =
        (options.kind ?? "message") === "message" && options.quiet !== true
          ? fyiHint({
              body,
              summary: summary === "" ? undefined : summary,
              to: primary.name,
            })
          : undefined;

      return hint === undefined ? base : { ...base, hint };
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, http),
      Deadline.timeoutOrElse({
        duration: Deadline.OPERATION_MS,
        orElse: () =>
          Effect.fail(
            refused("Uncertain")(
              "Caller deadline exceeded; admission may have reached the mailbox. Check pending/inbox before resending."
            )
          ),
      }),
      Effect.mapError((error) => {
        if (accepted.length > 0) {
          return refused("Partial")(
            `Accepted by ${accepted.map((entry) => `${entry.to} (id ${entry.id})`).join(", ")}; remaining delivery failed: ${reasonOf(error)}. Do not resend to accepted recipients.`
          );
        }

        return Schema.is(NotDelivered)(error)
          ? error
          : refused("NotAttempted")(reasonOf(error));
      })
    );
  },
  Effect.scoped
);
