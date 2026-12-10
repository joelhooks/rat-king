import {
  plaintext,
  plaintextSuite,
  seal as sealEnvelope,
  suite,
} from "@rat-king/envelope";
import { canonical } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { XrpcErrorBody } from "@rat-king/lexicon/runtime";
import * as Resolve from "@rat-king/lexicon/runtime.resolveLease";
import { Transport } from "@rat-king/lexicon/transport";
import type { Response as XrpcResponse } from "@rat-king/lexicon/transport";
import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { base64url, Document, DidResolver, documentResolver } from "./auth.ts";
import * as Deadline from "./deadline.ts";
import { clientError, MailboxClientError } from "./error.ts";
import { Identity, signingFor } from "./identity.ts";
import type { RuntimeIdentity } from "./identity.ts";
import { PayloadJson } from "./payload.ts";
import type { PayloadValue } from "./payload.ts";
import { lookupPresence } from "./record-visibility.ts";
import type { RetryObserver } from "./retry-metrics.ts";
import { randomTid } from "./tid.ts";
import { transportLayer } from "./transport.ts";

export interface LeaseFence {
  readonly did: string;
  readonly leaseId: string;
  readonly generation: number;
}

export interface SendOptions {
  readonly critical?: boolean;
  readonly woke?: boolean;
  readonly wakeReason?: Send.InputValue["wakeReason"];
  readonly recordType?: string;
  readonly replyTo?: Defs.MessageRefValue;
  readonly expiresAt?: string;
  readonly fence?: LeaseFence;
  readonly urgent?: true;
  readonly encrypt?: boolean;
}

const ownBrand: unique symbol = Symbol("OwnIdentity");

export interface OwnIdentity {
  readonly [ownBrand]: true;
}

const identities = new WeakMap<OwnIdentity, RuntimeIdentity>();

export const ownIdentity = Effect.fn("Mailbox.ownIdentity")(
  function* ownIdentity(value: RuntimeIdentity) {
    const identity =
      "sign" in value
        ? value
        : yield* Schema.decodeUnknownEffect(Identity)(value).pipe(
            Effect.mapError(clientError)
          );

    yield* signingFor(identity).pipe(Effect.mapError(clientError));

    const handle: OwnIdentity = Object.freeze<OwnIdentity>({
      [ownBrand]: true,
    });

    identities.set(handle, identity);

    return handle;
  }
);

export const resolveOwnIdentity = (handle: OwnIdentity) =>
  identities.get(handle);

export type PeerDocument = typeof Document.Type;

export type SendOutcome =
  | { readonly _tag: "NotAttempted"; readonly reason: string }
  | { readonly _tag: "Rejected"; readonly error: MailboxClientError }
  | { readonly _tag: "Accepted"; readonly receipt: Send.OutputValue["receipt"] }
  | { readonly _tag: "Uncertain"; readonly error: MailboxClientError };

export const SendOutcomes = Data.taggedEnum<SendOutcome>();

export type SendResult = SendOutcome & { readonly cc?: SendOutcome };

export interface SealOptions {
  readonly encrypt?: boolean;
  readonly replyTo?: Defs.MessageRefValue;
  readonly summary?: string;
  readonly thread?: string;
}

export interface SealedMessage {
  readonly envelope: Defs.EncryptedEnvelopeValue;
  readonly messageId: string;
}

export class PreparedMailbox extends Context.Service<
  PreparedMailbox,
  {
    readonly sealPayload: (
      to: string,
      body: string,
      opts?: SealOptions
    ) => Effect.Effect<SealedMessage, MailboxClientError>;
    readonly sendSealed: (
      envelope: Defs.EncryptedEnvelopeValue,
      fence?: LeaseFence
    ) => Effect.Effect<SendOutcome>;
  }
>()("mailbox/PreparedMailbox") {}

export const seal = Effect.fn("Mailbox.sealPayload")(function* seal(
  to: string,
  body: string,
  opts?: SealOptions
) {
  const client = yield* PreparedMailbox;

  return yield* client.sealPayload(to, body, opts);
});

export const sendSealed = Effect.fn("Mailbox.sendSealed")(function* sendSealed(
  envelope: Defs.EncryptedEnvelopeValue,
  fence?: LeaseFence
) {
  const client = yield* PreparedMailbox;

  return yield* client.sendSealed(envelope, fence);
});

export interface PrepareOptions {
  readonly onRetryMetric?: RetryObserver;
  readonly own: OwnIdentity;
  readonly names?: {
    readonly from: string;
    readonly peers: Readonly<Record<string, string>>;
  };
  readonly peers: readonly PeerDocument[];
  readonly endpoint: string;
  readonly serviceDid: string;
}

const failure = (reason: string) => new MailboxClientError({ reason });

const invalidPeer = (reason: string) =>
  new MailboxClientError({ error: "InvalidPeerDocument", reason });

const directIntent = { wakeReason: "to", woke: true } as const;

const sameDocument = (a: PeerDocument, b: PeerDocument) =>
  base64url(canonical(a)) === base64url(canonical(b));

const responseBody = Effect.fn("MailboxSender.responseBody")(
  function* responseBody(response: XrpcResponse) {
    if (response.kind !== "json") {
      return yield* new XrpcFailure({
        error: "NonJsonResponse",
        response: response.body,
        status: response.status,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      const result = yield* Schema.decodeUnknownEffect(XrpcErrorBody)(
        response.body
      ).pipe(Effect.result);

      if (Result.isSuccess(result)) {
        return yield* new XrpcFailure({
          error: result.success.error,
          status: response.status,
          ...(result.success.message === undefined
            ? { response: result.success }
            : { message: result.success.message, response: result.success }),
        });
      }

      return yield* new XrpcFailure({
        error: "InvalidErrorResponse",
        response: { body: response.body },
        status: response.status,
      });
    }

    return response.body;
  }
);

export const prepareSender = Effect.fn("Mailbox.prepareSender")(
  function* prepareSender(options: PrepareOptions) {
    const identity = identities.get(options.own);

    if (identity === undefined) {
      return yield* failure("Unknown own identity handle");
    }

    const peers = new Map<string, PeerDocument>();

    for (const value of options.peers) {
      const peer = yield* Schema.decodeUnknownEffect(Document)(value).pipe(
        Effect.mapError(clientError)
      );

      const existing = peers.get(peer.id);

      if (existing !== undefined && !sameDocument(existing, peer)) {
        return yield* failure("Conflicting peer documents");
      }

      peers.set(peer.id, peer);
    }

    const resolverLayer = documentResolver((did) =>
      Effect.sync(() => peers.get(did))
    );

    const authLayer = transportLayer(
      options.endpoint,
      `${options.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
      identity
    );

    const transportContext = yield* Layer.build(authLayer);

    const transport = Context.get(transportContext, Transport);

    const resolverContext = yield* Layer.build(resolverLayer);

    const resolver = Context.get(resolverContext, DidResolver);

    const signingKey = yield* signingFor(identity).pipe(
      Effect.mapError(clientError)
    );

    const payloads = new WeakMap<
      Defs.EncryptedEnvelopeValue,
      Defs.SigningPayloadValue
    >();

    const copies = new WeakMap<
      Defs.EncryptedEnvelopeValue,
      Map<string, Defs.EncryptedEnvelopeValue>
    >();

    const sendXrpc = Effect.fn("MailboxSender.sendXrpc")(function* sendXrpc(
      input: Send.InputValue
    ) {
      const encoded = yield* Schema.encodeEffect(Send.Input)(input);

      const response = yield* transport.request({
        input: encoded,
        method: "POST",
        nsid: Send.Method.nsid,
        params: undefined,
      });

      const body = yield* responseBody(response);

      return yield* Schema.decodeUnknownEffect(Send.Output)(body);
    });

    const resolveLease = Effect.fn("MailboxSender.resolveLease")(
      function* resolveLease(did: string) {
        const params = yield* Schema.decodeUnknownEffect(
          Schema.toType(Resolve.Params)
        )({ did });

        const response = yield* transport.request({
          input: undefined,
          method: "GET",
          nsid: Resolve.Method.nsid,
          params: yield* Schema.encodeEffect(Resolve.Params)(params),
        });

        const body = yield* responseBody(response);

        const output = yield* Schema.decodeUnknownEffect(Resolve.Output)(body);

        return output.lease;
      },
      Effect.mapError(clientError)
    );

    const sealEnvelopeForPeer = Effect.fn("Mailbox.seal")(
      function* sealEnvelopeForPeer(
        to: string,
        body: string | ((messageId: string) => string),
        opts?: SendOptions
      ) {
        const now = yield* Clock.currentTimeMillis;

        const messageId = randomTid(now);

        const text = yield* Effect.try({
          catch: () =>
            new MailboxClientError({ reason: "Invalid message body factory" }),
          try: () =>
            Match.value(body).pipe(
              Match.when(Match.string, (value) => value),
              Match.orElse((factory) => factory(messageId))
            ),
        });

        const raw = {
          aad: {
            messageId,
            recipientDid: to,
            recipientKeyId: `${to}#encryption`,
            senderDid: identity.did,
          },
          body: new TextEncoder().encode(text),
          suite: opts?.encrypt === false ? plaintextSuite : suite,
          version: 1,
        };

        if (opts?.expiresAt !== undefined) {
          Object.assign(raw.aad, { expiresAt: opts.expiresAt });
        }

        if (opts?.replyTo !== undefined) {
          Object.assign(raw, { replyTo: opts.replyTo });
        }

        if (opts?.urgent !== undefined) {
          Object.assign(raw, { urgent: opts.urgent });
        }

        const payload = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.SigningPayload)
        )(raw).pipe(Effect.mapError(clientError));

        const recipient = plaintext(payload)
          ? {}
          : {
              recipientKey: yield* resolver.resolve(
                to,
                `${to}#encryption`,
                "keyAgreement"
              ),
            };

        const envelope = yield* sealEnvelope({
          ...recipient,
          payload,
          recipientKeyId: `${to}#encryption`,
          signingKey,
          signingKeyId: `${identity.did}#atproto`,
        }).pipe(Effect.mapError(clientError));

        payloads.set(envelope, payload);

        return envelope;
      }
    );

    const submit = Effect.fn("Mailbox.sendSealed")(function* submit(
      envelope: Defs.EncryptedEnvelopeValue,
      fence?: LeaseFence,
      intent: {
        readonly critical?: boolean;
        readonly resolvedFrom?: string;
        readonly woke: boolean;
        readonly wakeReason: Send.InputValue["wakeReason"];
      } = directIntent
    ) {
      if (
        envelope.aad.senderDid !== identity.did ||
        (fence !== undefined && fence.did !== identity.did)
      ) {
        return SendOutcomes.NotAttempted({
          reason: "Sender identity or fence mismatch",
        });
      }

      const raw = { envelope, ...intent };

      if (fence !== undefined) {
        Object.assign(raw, {
          generation: fence.generation,
          leaseId: fence.leaseId,
        });
      }

      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.toType(Send.Input)
      )(raw).pipe(Effect.mapError(clientError), Effect.result);

      if (Result.isFailure(decoded)) {
        return SendOutcomes.NotAttempted({ reason: decoded.failure.reason });
      }

      const result = yield* sendXrpc(decoded.success).pipe(
        Effect.mapError(clientError),
        Effect.result
      );

      if (Result.isSuccess(result)) {
        return SendOutcomes.Accepted({ receipt: result.success.receipt });
      }

      const error = result.failure;

      return error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500
        ? SendOutcomes.Rejected({ error })
        : SendOutcomes.Uncertain({ error });
    });

    const sealCopy = Effect.fn("Mailbox.sealCopy")(function* sealCopy(
      envelope: Defs.EncryptedEnvelopeValue,
      did: string
    ) {
      const payload = payloads.get(envelope);

      if (
        payload === undefined ||
        !peers.has(did) ||
        did === envelope.aad.recipientDid ||
        plaintext(envelope)
      ) {
        return yield* failure(
          "CC requires a locally sealed encrypted primary and a distinct known peer"
        );
      }

      const cached =
        copies.get(envelope) ?? new Map<string, Defs.EncryptedEnvelopeValue>();

      const prior = cached.get(did);

      if (prior !== undefined) {
        return prior;
      }

      const body = JSON.stringify({
        $type: "sh.mschf.ratking.mailbox.cc",
        body: new TextDecoder().decode(payload.body),
        primary: {
          messageId: envelope.aad.messageId,
          recipientDid: envelope.aad.recipientDid,
          senderDid: identity.did,
        },
      });

      const replyTo = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.MessageRef)
      )({
        messageId: envelope.aad.messageId,
        senderDid: identity.did,
      }).pipe(Effect.mapError(clientError));

      const copy = yield* sealEnvelopeForPeer(did, body, { replyTo });

      cached.set(did, copy);

      copies.set(envelope, cached);

      return copy;
    });

    const send = Effect.fn("Mailbox.send")(
      function* send(
        envelope: Defs.EncryptedEnvelopeValue,
        opts?: {
          readonly cc?: string;
          readonly critical?: boolean;
          readonly fence?: LeaseFence;
          readonly resolvedFrom?: string;
          readonly woke?: boolean;
          readonly wakeReason?: Send.InputValue["wakeReason"];
        }
      ): Effect.fn.Return<SendResult> {
        if (
          !peers.has(envelope.aad.recipientDid) &&
          !(plaintext(envelope) && payloads.has(envelope))
        ) {
          return SendOutcomes.NotAttempted({ reason: "Unknown primary peer" });
        }

        const intent = {
          wakeReason: opts?.wakeReason ?? "to",
          woke: opts?.woke ?? true,
        };

        if (opts?.critical !== undefined) {
          Object.assign(intent, { critical: opts.critical });
        }

        if (opts?.resolvedFrom !== undefined) {
          Object.assign(intent, { resolvedFrom: opts.resolvedFrom });
        }

        const primary = yield* submit(envelope, opts?.fence, intent);

        if (opts?.cc === undefined) {
          return primary;
        }

        if (plaintext(envelope)) {
          return {
            ...primary,
            cc: SendOutcomes.NotAttempted({
              reason: "Plaintext primary is readable by observers without a CC",
            }),
          };
        }

        const payload = payloads.get(envelope);

        const did = opts.cc;

        if (
          payload === undefined ||
          !peers.has(did) ||
          did === envelope.aad.recipientDid ||
          !Predicate.isTagged(primary, "Accepted")
        ) {
          return {
            ...primary,
            cc: SendOutcomes.NotAttempted({
              reason:
                "CC requires an accepted locally sealed primary and a distinct known peer",
            }),
          };
        }

        const ccResult = yield* sealCopy(envelope, did).pipe(
          Effect.flatMap((copy) =>
            submit(copy, opts?.fence, { wakeReason: "cc", woke: false })
          ),
          Effect.mapError(clientError),
          Effect.catch((error) =>
            Effect.succeed(SendOutcomes.NotAttempted({ reason: error.reason }))
          )
        );

        return { ...primary, cc: ccResult };
      },
      Deadline.timeoutOrElse({
        duration: Deadline.OPERATION_MS,
        orElse: (): Effect.Effect<SendResult> =>
          Effect.succeed(
            SendOutcomes.Uncertain({
              error: new MailboxClientError({
                reason:
                  "Send deadline exceeded; admission may have reached the mailbox",
              }),
            })
          ),
      })
    );

    const sealPayload = Effect.fn("Mailbox.sealPayload")(function* sealPayload(
      to: string,
      body: string,
      opts?: SealOptions
    ) {
      const from = options.names?.from;

      const recipient = options.names?.peers[to];

      if (from === undefined || recipient === undefined) {
        return yield* failure(
          "Payload sealing requires sender and recipient names"
        );
      }

      const envelope = yield* sealEnvelopeForPeer(
        to,
        (id) => {
          const payload: PayloadValue = {
            body,
            cc: [],
            from,
            kind: opts?.replyTo === undefined ? "message" : "reply",
            thread: opts?.thread ?? id,
            to: recipient,
          };

          if (opts?.summary !== undefined) {
            Object.assign(payload, { summary: opts.summary });
          }

          if (opts?.replyTo !== undefined) {
            Object.assign(payload, { replyTo: opts.replyTo.messageId });
          }

          return Schema.encodeSync(PayloadJson)(payload);
        },
        opts
      ).pipe(Effect.mapError(clientError));

      return { envelope, messageId: envelope.aad.messageId };
    });

    const refresh = Effect.fn("Mailbox.refresh")(
      function* refresh(did: string, purpose: "read" | "send" = "read") {
        const params = yield* Schema.decodeUnknownEffect(Peer.Params)({
          did,
        }).pipe(Effect.mapError(clientError));

        const response = yield* transport
          .request({
            input: undefined,
            method: "GET",
            nsid: Peer.Method.nsid,
            params: yield* Schema.encodeEffect(Peer.Params)(params).pipe(
              Effect.mapError(clientError)
            ),
          })
          .pipe(Effect.mapError(clientError));

        if (response.status !== 200) {
          const result =
            response.kind === "json"
              ? Schema.decodeUnknownOption(XrpcErrorBody)(response.body)
              : Option.none();

          const refusal = {
            reason:
              Option.isSome(result) && result.value.error === "Retired"
                ? (result.value.message ?? "Peer is retired")
                : "Peer directory request refused",
            status: response.status,
          };

          if (Option.isSome(result)) {
            Object.assign(refusal, { error: result.value.error });
          }

          return yield* new MailboxClientError(refusal);
        }

        if (response.kind !== "json") {
          return yield* invalidPeer("Peer directory response is not JSON");
        }

        const output = yield* Schema.decodeUnknownEffect(Peer.Output)(
          response.body
        ).pipe(
          Effect.mapError(() =>
            invalidPeer("Peer directory response has an invalid document")
          )
        );

        if (purpose === "send" && output.retired !== undefined) {
          const { name, retiredAt, successor } = output.retired;

          return yield* new MailboxClientError({
            error: "Retired",
            reason: `${name} was retired at ${retiredAt}; ${successor === undefined ? "no successor" : `current row is ${successor}`}`,
            status: 410,
          });
        }

        const peer = yield* Schema.decodeUnknownEffect(Document)(
          output.document
        ).pipe(
          Effect.mapError(() =>
            invalidPeer("Peer directory returned an invalid DID document")
          )
        );

        const existing = peers.get(did);

        if (
          peer.id !== did ||
          (existing !== undefined && !sameDocument(existing, peer))
        ) {
          return yield* invalidPeer(
            "Peer directory conflict; retained trusted document"
          );
        }

        peers.set(did, peer);

        return peer;
      },
      (effect) =>
        effect.pipe(
          Deadline.timeout(Deadline.REQUEST_MS),
          Effect.mapError(clientError)
        )
    );

    const presence = (did: string) =>
      lookupPresence(did).pipe(Effect.provideService(Transport, transport));

    return {
      authLayer,
      identity,
      presence,
      refresh,
      resolveLease,
      resolverLayer,
      seal: sealEnvelopeForPeer,
      sealCopy,
      sealPayload,
      send,
      sendSealed: submit,
      transport,
    };
  }
);
