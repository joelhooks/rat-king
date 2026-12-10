import * as Defs from "@rat-king/lexicon/defs";
import { Context, Effect, Layer, Schema } from "effect";

import { consume } from "./consume.ts";
import type { ConsumeOptions, MessageMeta } from "./consume.ts";
import { readPendingPush } from "./device.ts";
import { clientError, MailboxClientError } from "./error.ts";
import { readMailboxHealth } from "./health.ts";
import { layer, RatKingMailbox } from "./mailbox.ts";
import type { OpenedMessage } from "./mailbox.ts";
import { readRetirements } from "./retirements.ts";
import { prepareSender } from "./sender.ts";
import type { PrepareOptions } from "./sender.ts";
import { readTurnHealth } from "./turn-health.ts";

export {
  ownIdentity,
  PreparedMailbox,
  prepareSender,
  seal,
  SendOutcomes,
  sendSealed,
} from "./sender.ts";

export type {
  OwnIdentity,
  PeerDocument,
  PrepareOptions,
  SealedMessage,
  SealOptions,
  SendOutcome,
  SendResult,
} from "./sender.ts";

const failure = (reason: string) => new MailboxClientError({ reason });

export const prepare = Effect.fn("Mailbox.prepare")(function* prepare(
  options: PrepareOptions
) {
  const sender = yield* prepareSender(options);

  const config = {
    documents: yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.toType(Defs.DidDocument))
    )(options.peers).pipe(Effect.mapError(clientError)),
    endpoint: options.endpoint,
    identity: sender.identity,
    serviceDid: options.serviceDid,
  };

  if (options.onRetryMetric !== undefined) {
    Object.assign(config, { onRetryMetric: options.onRetryMetric });
  }

  const mailboxContext = yield* Layer.build(
    layer(config, sender.resolverLayer)
  );

  const mailbox = Context.get(mailboxContext, RatKingMailbox);

  let consuming = false;

  return {
    consume: <E, R>(
      handler: (
        message: OpenedMessage,
        meta: MessageMeta
      ) => Effect.Effect<void, E, R>,
      opts: ConsumeOptions
    ) =>
      Effect.suspend(() => {
        if (consuming) {
          return Effect.fail(failure("Consumer already active"));
        }

        consuming = true;

        const consumeOptions = { ...opts };

        if (
          consumeOptions.onRetryMetric === undefined &&
          options.onRetryMetric !== undefined
        ) {
          Object.assign(consumeOptions, {
            onRetryMetric: options.onRetryMetric,
          });
        }

        return consume(
          mailbox,
          sender.identity.did,
          handler,
          consumeOptions
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              consuming = false;
            })
          )
        );
      }),
    head: mailbox
      .list({ afterSeq: 0, limit: 1 })
      .pipe(Effect.map(({ throughSeq }) => throughSeq)),
    health: (did: string, name: string) =>
      readMailboxHealth(sender.transport, did, name),
    mailbox,
    open: mailbox.open,
    pendingPush: (did: string) => readPendingPush(sender.transport, did),
    presence: sender.presence,
    refresh: sender.refresh,
    resolveLease: mailbox.lease.resolve,
    retirements: () => readRetirements(sender.transport),
    seal: sender.seal,
    sealCopy: sender.sealCopy,
    sealPayload: sender.sealPayload,
    send: sender.send,
    sendSealed: sender.sendSealed,
    turnHealth: (
      did: string,
      name: string,
      session: string,
      startsOnly = false
    ) => readTurnHealth(sender.transport, did, name, session, startsOnly),
  };
});
