import {
  canonical,
  canonicalDecode,
  plaintext,
} from "@rat-king/envelope/canonical";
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
import { missingPeerResponse } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";
import { withId } from "./same-tid.ts";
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

const keyOf = (message: {
  readonly messageId: string;
  readonly senderDid: string;
}) => `${message.senderDid} ${message.messageId}`;

const flipped = (bytes: Uint8Array) => bytes.map((byte) => 255 - byte);

const spoiled = Effect.fn("Test.spoiled")(function* spoiled(
  envelope: Defs.EncryptedEnvelopeValue
) {
  if (!plaintext(envelope)) {
    return flipped(envelope.ciphertext);
  }

  const signed = yield* canonicalDecode(envelope.ciphertext).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.toType(Defs.SignedMessage))
    )
  );

  return canonical({
    ...signed,
    appSignature: {
      ...signed.appSignature,
      signature: signed.appSignature.signature.with(
        0,
        255 - (signed.appSignature.signature[0] ?? 0)
      ),
    },
  });
});

type LookupAnswer = "down" | "forbidden" | "found" | "missing";

const noFault = (_id: string): AckFault => "none";

const noRefusal = (_id: string) => false;

const alwaysFound = (): LookupAnswer => "found";

export const ackMailbox = Effect.fn("Test.ackMailbox")(function* ackMailbox(
  overrides: Parameters<typeof harness>[3] = {},
  project?: string,
  most?: number
) {
  const named = (name: string) =>
    project === undefined ? name : `${project}/${name}`;

  const reader = named("tester");
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const own = yield* identity("did:web:tester.agents.example.invalid");
  const ownDocument = yield* document(own);

  const people = {
    newcomer: yield* identity("did:web:newcomer.agents.example.invalid"),
    other: yield* identity("did:web:other.agents.example.invalid"),
    peer: yield* identity("did:web:peer.agents.example.invalid"),
    stranger: yield* identity("did:web:stranger.agents.example.invalid"),
  };

  const documents = {
    other: yield* document(people.other),
    peer: yield* document(people.peer),
    tester: ownDocument,
  };

  const lookupAnswers = {
    down: { body: { error: "MailboxUnavailable" }, status: 503 },
    forbidden: { body: { error: "Forbidden" }, status: 403 },
    found: {
      body: {
        document: yield* Schema.encodeEffect(Defs.DidDocument)(
          yield* document(people.newcomer)
        ),
      },
      status: 200,
    },
    missing: undefined,
  };

  const server = successorMailbox(most);
  const attempts: { readonly at: number; readonly id: string }[] = [];
  const acked: string[] = [];
  const ackedKeys: string[] = [];
  const deliveredKeys = new Set<string>();
  const sealed = new Map<string, Defs.EncryptedEnvelopeValue>();
  const renewals = { failed: 0, worked: 0 };
  let fault = noFault;
  let lookup = alwaysFound;
  let listing: Effect.Effect<void> = Effect.void;
  let paging: Effect.Effect<void> = Effect.void;
  let lists = 0;
  let refusingLists = false;
  let outage = false;
  let refusesDelivery = noRefusal;
  let releases = 0;

  const http = HttpClient.make((request) =>
    Effect.gen(function* serve() {
      const nsid = new URL(request.url).pathname;
      const now = yield* Clock.currentTimeMillis;

      const body = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "{}";

      const missing =
        missingPeerResponse(request, people.stranger.did) ??
        (missingPeerResponse(request, people.newcomer.did) === undefined
          ? undefined
          : missingPeerResponse(
              request,
              people.newcomer.did,
              lookupAnswers[lookup()]
            ));

      if (missing !== undefined) {
        return HttpClientResponse.fromWeb(request, missing);
      }

      if (nsid.endsWith(".listWaiting")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "InvalidRequest" }, { status: 404 })
        );
      }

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

      if (nsid.endsWith(".listPage")) {
        yield* paging;

        if (outage) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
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

      if (nsid.endsWith(".deliver")) {
        const { message } = yield* Schema.decodeUnknownEffect(Settled)(body);

        if (outage || refusesDelivery(message.messageId)) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        }

        deliveredKeys.add(keyOf(message));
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
        ackedKeys.push(keyOf(message));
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
        directory.record(named(name), value)
      )
    ).pipe(Effect.orDie)
  ).pipe(
    Layer.provideMerge(
      harness(state, http, [], {
        ...overrides,
        secrets: new Map([[secretName(reader), JSON.stringify(own)]]),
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
    notice: "held" | "sent" = "sent",
    id?: string,
    text?: string,
    encrypt?: boolean
  ) {
    const sender = yield* prepare({
      endpoint: "https://mailbox.example.invalid",
      own: yield* ownIdentity(people[from]),
      peers: [ownDocument],
      serviceDid: "did:web:mailbox.example.invalid",
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));

    const seal = sender.seal(
      own.did,
      (thread) =>
        text ??
        Schema.encodeSync(PayloadJson)({
          body: "mail",
          from: named(from),
          thread,
          to: reader,
          ...extra,
        }),
      { encrypt: encrypt === true }
    );

    const envelope = yield* id === undefined
      ? seal.pipe(
          Effect.repeat({
            until: ({ aad }) =>
              ![...sealed.values()].some(
                (other) => other.aad.messageId === aad.messageId
              ),
          })
        )
      : withId(id, seal);

    sealed.set(keyOf(envelope.aad), envelope);
    yield* post(envelope, "accepted", notice);

    return envelope.aad.messageId;
  });

  return {
    acked,
    ackedKeys,
    add,
    attempts,
    connected: server.connected,
    cut: server.cut,
    delivered: () => [...deliveredKeys],
    documents,
    fail: (next: (id: string) => AckFault) => {
      fault = next;
    },
    failRelease: server.failRelease,
    forget: server.forget,
    latePongs: server.latePongs,
    layer,
    line: server.line,
    lists: () => lists,
    lookup: (next: () => LookupAnswer) => {
      lookup = next;
    },
    notify: server.notify,
    outage: (down: boolean) => {
      outage = down;
    },
    people,
    reader,
    redeliver: Effect.suspend(() =>
      Effect.forEach(
        [...sealed].filter(
          ([key]) => deliveredKeys.has(key) && !ackedKeys.includes(key)
        ),
        ([, envelope]) => post(envelope, "delivered"),
        { discard: true }
      )
    ),
    refuseDeliveries: (next: (id: string) => boolean) => {
      refusesDelivery = next;
    },
    refuseLists: (refuse: boolean) => {
      refusingLists = refuse;
    },
    releases: () => releases,
    renewals,
    sent: server.requests,
    slowLists: (wait: Effect.Effect<void>) => {
      listing = wait;
    },
    slowPages: (wait: Effect.Effect<void>) => {
      paging = wait;
    },
    spoil: Effect.fn("Test.spoil")(function* spoil(
      from: keyof typeof people,
      id: string
    ) {
      const key = keyOf({ messageId: id, senderDid: people[from].did });

      for (const [index, event] of server.events.entries()) {
        if (keyOf(event.envelope.aad) === key) {
          server.events[index] = {
            ...event,
            envelope: {
              ...event.envelope,
              ciphertext: yield* spoiled(event.envelope),
            },
          };
        }
      }
    }),
    state,
  };
});
