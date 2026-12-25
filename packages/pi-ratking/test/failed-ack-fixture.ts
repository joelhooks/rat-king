import * as Defs from "@rat-king/lexicon/defs";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { ownIdentity, prepare } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { secretName } from "@rat-king/ratking-client/name";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import type { PayloadValue } from "@rat-king/ratking-client/payload";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { harness } from "./harness.ts";
import { successorMailbox } from "./successor-fixture.ts";

const Settled = Schema.fromJsonString(
  Schema.Struct({ message: Defs.MessageRef })
);

type AckFault = "busy" | "drop" | "hang" | "limit" | "none" | "refuse";

const refusals = {
  busy: ["MailboxUnavailable", 503],
  limit: ["RateLimited", 429],
  refuse: ["Forbidden", 403],
} as const;

const noFault = (_id: string): AckFault => "none";

export const ackMailbox = Effect.fn("Test.ackMailbox")(function* ackMailbox() {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const own = yield* identity("did:web:tester.agents.example.invalid");
  const ownDocument = yield* document(own);

  const people = {
    other: yield* identity("did:web:other.agents.example.invalid"),
    peer: yield* identity("did:web:peer.agents.example.invalid"),
  };

  const documents = {
    other: yield* document(people.other),
    peer: yield* document(people.peer),
    tester: ownDocument,
  };

  const server = successorMailbox();
  const attempts: { readonly at: number; readonly id: string }[] = [];
  const acked: string[] = [];
  const sealed = new Map<string, Defs.EncryptedEnvelopeValue>();
  const renewals = { failed: 0, worked: 0 };
  let fault = noFault;
  let listing: Effect.Effect<void> = Effect.void;
  let lists = 0;
  let refusingLists = false;
  let outage = false;
  let releases = 0;

  const http = HttpClient.make((request) =>
    Effect.gen(function* serve() {
      const nsid = new URL(request.url).pathname;
      const now = yield* Clock.currentTimeMillis;

      const body = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "{}";

      if (nsid.endsWith(".list")) {
        lists += 1;
        yield* listing;

        if (refusingLists) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              { error: "MailboxUnavailable", message: "Lists are refused" },
              { status: 503 }
            )
          );
        }
      }

      if (nsid.endsWith(".renewLease")) {
        if (outage) {
          renewals.failed += 1;

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        }

        renewals.worked += 1;

        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Renew.Input)
        )(body);

        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            lease: {
              ...server.attempts.at(-1),
              ...input,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
            },
          })
        );
      }

      if (nsid.endsWith(".releaseLease")) {
        releases += 1;
      }

      if (nsid.endsWith(".ack")) {
        const { message } = yield* Schema.decodeUnknownEffect(Settled)(body);
        attempts.push({ at: now, id: message.messageId });
        const failing = fault(message.messageId);

        if (failing === "hang") {
          return yield* Effect.never;
        }

        if (failing === "drop") {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          });
        }

        if (failing !== "none") {
          const [error, status] = refusals[failing];

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error }, { status })
          );
        }

        acked.push(message.messageId);
      }

      return yield* server.http.execute(request);
    }).pipe(
      Effect.catchIf(
        (error) => !HttpClientError.isHttpClientError(error),
        Effect.die
      )
    )
  );

  const layer = Layer.effectDiscard(
    Directory.use((directory) =>
      Effect.forEach(Object.entries(documents), ([name, value]) =>
        directory.record(name, value)
      )
    ).pipe(Effect.orDie)
  ).pipe(
    Layer.provideMerge(
      harness(state, http, [], {
        secrets: new Map([[secretName("tester"), JSON.stringify(own)]]),
      })
    ),
    Layer.provideMerge(server.socket)
  );

  const post = Effect.fn("Test.postAckMail")(function* post(
    envelope: Defs.EncryptedEnvelopeValue,
    phase: "accepted" | "delivered",
    notice: "held" | "sent" = "sent"
  ) {
    const seq = server.events.length + 1;
    const now = yield* Clock.currentTimeMillis;

    server.events.push(
      yield* Schema.decodeUnknownEffect(Schema.toType(Defs.MessageEvent))({
        $type: "sh.mschf.ratking.defs#messageEvent",
        envelope,
        receipt: {
          message: {
            messageId: envelope.aad.messageId,
            senderDid: envelope.aad.senderDid,
          },
          recipientDid: own.did,
          recordedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          seq,
          state: phase,
        },
        seq,
      })
    );

    if (!outage && notice === "sent") {
      server.notify();
    }
  });

  const add = Effect.fn("Test.addAckMail")(function* add(
    from: keyof typeof people,
    extra: Partial<PayloadValue> = {},
    notice: "held" | "sent" = "sent"
  ) {
    const sender = yield* prepare({
      endpoint: "https://mailbox.example.invalid",
      own: yield* ownIdentity(people[from]),
      peers: [ownDocument],
      serviceDid: "did:web:mailbox.example.invalid",
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));

    const envelope = yield* sender
      .seal(
        own.did,
        (id) =>
          Schema.encodeSync(PayloadJson)({
            body: "mail",
            from,
            thread: id,
            to: "tester",
            ...extra,
          }),
        { encrypt: false }
      )
      .pipe(Effect.repeat({ until: ({ aad }) => !sealed.has(aad.messageId) }));

    sealed.set(envelope.aad.messageId, envelope);
    yield* post(envelope, "accepted", notice);

    return envelope.aad.messageId;
  });

  return {
    acked,
    add,
    attempts,
    connected: server.connected,
    fail: (next: (id: string) => AckFault) => {
      fault = next;
    },
    forget: server.forget,
    layer,
    lists: () => lists,
    notify: server.notify,
    outage: (down: boolean) => {
      outage = down;
    },
    redeliver: Effect.suspend(() =>
      Effect.forEach(
        [...sealed].filter(([id]) => !acked.includes(id)),
        ([, envelope]) => post(envelope, "delivered"),
        { discard: true }
      )
    ),
    refuseLists: (refuse: boolean) => {
      refusingLists = refuse;
    },
    releases: () => releases,
    renewals,
    slowLists: (wait: Effect.Effect<void>) => {
      listing = wait;
    },
    state,
  };
});
