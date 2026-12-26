import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import * as Waiting from "@rat-king/lexicon/mailbox.listWaiting";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { ownIdentity, prepare } from "@rat-king/mailbox-client";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import type { PayloadValue } from "@rat-king/ratking-client/payload";
import type { Console } from "effect";
import { Clock, DateTime, Effect, Layer, Predicate, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";

import { WebSocketPort } from "../../../packages/mailbox-client/src/watch.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { withId } from "../../../packages/pi-ratking/test/same-tid.ts";

export const ENDPOINT = "https://mailbox.example.invalid";

export const SERVICE = "did:web:mailbox.example.invalid";

export const TESTER = "did:web:tester.agents.example.invalid";

export const PEER = "did:web:peer.agents.example.invalid";

export const LEASE_ID = "3mxcx45mn7sex";

export interface FakeLease {
  readonly did: string;
  readonly expiresAt: string;
  readonly generation: number;
  readonly harness: Schema.Json;
  readonly leaseId: string;
}

export interface Call {
  readonly body: Schema.Json;
  readonly nsid: string;
}

export interface Mail {
  readonly event: Defs.MessageEventValue;
  state: string;
}

export const peopleFor = Effect.fn("Fixture.peopleFor")(function* peopleFor(
  testerDid: string
) {
  const tester = yield* identity(testerDid);

  const peer = yield* identity(PEER);

  const other = yield* identity("did:web:other.agents.example.invalid");

  return {
    other,
    otherDocument: yield* document(other),
    peer,
    peerDocument: yield* document(peer),
    tester,
    testerDocument: yield* document(tester),
  };
});

export const people = peopleFor(TESTER);

export type People = Effect.Success<typeof people>;

export const mail = Effect.fn("Fixture.mail")(
  function* mail(
    who: People,
    seq: number,
    state: string,
    payload: Omit<PayloadValue, "from"> & { readonly from?: string },
    {
      id,
      sender = "peer",
      urgent,
      record,
    }: {
      readonly id?: string;
      readonly sender?: "other" | "peer";
      readonly urgent?: true;
      readonly record?: string | undefined;
    } = {}
  ) {
    const client = yield* prepare({
      endpoint: ENDPOINT,
      own: yield* ownIdentity(who[sender]),
      peers: [who.testerDocument],
      serviceDid: SERVICE,
    });

    const text = yield* Schema.encodeEffect(PayloadJson)({
      from: sender,
      to: "tester",
      ...payload,
    });

    const seal = client.seal(
      who.tester.did,
      record ?? text,
      urgent === true ? { encrypt: false, urgent } : { encrypt: false }
    );

    const envelope = yield* id === undefined ? seal : withId(id, seal);

    const event = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.MessageEvent)
    )({
      $type: "sh.mschf.ratking.defs#messageEvent",
      envelope,
      receipt: {
        message: {
          messageId: envelope.aad.messageId,
          senderDid: envelope.aad.senderDid,
        },
        recipientDid: who.tester.did,
        seq,
        state,
      },
      seq,
    });

    return { event, state } satisfies Mail;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer)
);

const receiptOf = (entry: Mail) => ({
  ...entry.event.receipt,
  state: entry.state,
});

const Fenced = Schema.Struct({
  did: Schema.String,
  harness: Schema.Json,
  leaseId: Schema.optionalKey(Schema.String),
});

const Referenced = Schema.Struct({
  message: Schema.Struct({
    messageId: Schema.String,
    senderDid: Schema.String,
  }),
});

const Sent = Schema.Struct({
  envelope: Defs.EncryptedEnvelope,
  generation: Schema.optionalKey(Schema.Int),
  leaseId: Schema.optionalKey(Schema.String),
});

const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? new TextDecoder().decode(request.body.body)
    : "{}";

export interface FakeAttention {
  prefs: Schema.Json;
  status: Schema.Json;
}

export const quietAttention = (): FakeAttention => ({
  prefs: {
    allow: [],
    forward: [],
    log: false,
    model: { body: "summary", kind: "none", timeoutMs: 30_000 },
    mute: [],
    refuse: [],
    version: "0.1",
  },
  status: {
    $type: "sh.mschf.ratking.attention.status",
    state: "available",
    version: "0.1",
  },
});

export interface FakeIssuer {
  readonly peers?: (
    did: string
  ) => Effect.Effect<{ readonly body: Schema.Json; readonly status: number }>;
  readonly unregisteredAtAdmission?: ReadonlySet<string>;
  readonly behind?: ReadonlyMap<
    string,
    { readonly lastAckAt: string; readonly quietWaiting: number }
  >;
  readonly liveNames?: readonly Schema.Json[];
  readonly roles?: readonly Schema.Json[];
  readonly routes?: ReadonlyMap<
    string,
    { readonly status: number; readonly body: Schema.Json }
  >;
}

const ROLE_PAGE = 2;

const LIST_PAGE = 100;

const unavailable = { body: { error: "MailboxUnavailable" }, status: 503 };

const isDirectoryRequest = (nsid: string) =>
  nsid.includes(".identity.") || nsid.endsWith(".getPeerDocument");

const issuerAnswer = (issuer: FakeIssuer, nsid: string, url: URL) => {
  if (
    nsid.endsWith(".listNames") &&
    url.searchParams.get("status") === "live" &&
    issuer.liveNames !== undefined
  ) {
    return { body: { names: issuer.liveNames }, status: 200 };
  }

  if (nsid.endsWith(".resolveRecipient")) {
    return (
      issuer.routes?.get(url.searchParams.get("name") ?? "") ?? unavailable
    );
  }

  if (!nsid.endsWith(".listRoles") || issuer.roles === undefined) {
    return unavailable;
  }

  const start = Number(url.searchParams.get("cursor") ?? 0);
  const roles = issuer.roles.slice(start, start + ROLE_PAGE);

  return {
    body:
      start + ROLE_PAGE < issuer.roles.length
        ? { cursor: String(start + ROLE_PAGE), roles }
        : { roles },
    status: 200,
  };
};

const directoryAnswer = Effect.fn("Fixture.directoryAnswer")(
  function* directoryAnswer(
    issuer: FakeIssuer,
    nsid: string,
    url: URL,
    documents: Map<string, Schema.Json>
  ) {
    if (!nsid.endsWith(".getPeerDocument")) {
      return issuerAnswer(issuer, nsid, url);
    }

    const did = url.searchParams.get("did") ?? "";

    if (issuer.peers !== undefined) {
      return yield* issuer.peers(did);
    }

    const existing = documents.get(did);

    if (existing !== undefined) {
      return { body: { document: existing }, status: 200 };
    }

    const peer = yield* identity(did);
    const publicDocument = yield* document(peer);

    const wire = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
      JSON.stringify(publicDocument)
    );

    documents.set(did, wire);

    return { body: { document: wire }, status: 200 };
  }
);

export const fakeMailbox = (
  mails: readonly Mail[],
  held?: FakeLease,
  attention: FakeAttention = quietAttention(),
  issuer: FakeIssuer = {}
) => {
  const calls: Call[] = [];
  const sends: Defs.EncryptedEnvelopeValue[] = [];
  let lease = held;

  const listing = (params: URLSearchParams) => {
    const after = Number(params.get("afterSeq") ?? 0);
    const skip = Number(params.get("cursor") ?? 0);
    const waiting = mails.filter((entry) => entry.event.seq > after);
    const next = skip + LIST_PAGE;

    return Schema.decodeUnknownEffect(Schema.toType(List.Output))({
      ...(next < waiting.length ? { cursor: String(next) } : undefined),
      events: waiting
        .slice(skip, next)
        .map((entry) => ({ ...entry.event, receipt: receiptOf(entry) })),
      throughSeq: Math.max(0, ...mails.map((entry) => entry.event.seq)),
    }).pipe(Effect.flatMap(Schema.encodeEffect(List.Output)));
  };

  const acquisition = (text: string, now: number) =>
    Effect.gen(function* acquire() {
      const input = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Fenced)
      )(text);

      const resumes = input.leaseId === lease?.leaseId;

      if (
        lease !== undefined &&
        Date.parse(lease.expiresAt) > now &&
        !resumes
      ) {
        return {
          body: { error: "LeaseHeld", message: "Lease is held" },
          status: 409,
        };
      }

      lease = {
        did: input.did,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
        generation: resumes
          ? (lease?.generation ?? 1)
          : (lease?.generation ?? 0) + 1,
        harness: input.harness,
        leaseId: LEASE_ID,
      };

      return { body: { lease }, status: 200 };
    });

  const renewal = (text: string, now: number) =>
    Effect.gen(function* renew() {
      const input = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Renew.Input)
      )(text);

      if (
        lease === undefined ||
        Date.parse(lease.expiresAt) <= now ||
        lease.leaseId !== input.leaseId ||
        lease.generation !== input.generation ||
        lease.did !== input.did
      ) {
        return { body: { error: "LeaseMismatch" }, status: 409 };
      }

      lease = { ...lease, expiresAt: input.expiresAt };

      return { body: { lease }, status: 200 };
    });

  const settlement = (text: string, state: string) =>
    Effect.gen(function* settle() {
      const input = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Referenced)
      )(text);

      const entry = mails.find(
        (candidate) =>
          candidate.event.receipt.message.messageId ===
            input.message.messageId &&
          candidate.event.receipt.message.senderDid === input.message.senderDid
      );

      if (entry === undefined) {
        return { body: { error: "MessageNotFound" }, status: 404 };
      }

      if (state === "acked" && entry.state === "expired") {
        return {
          body: { error: "InvalidTransition", message: "Expired message" },
          status: 409,
        };
      }

      entry.state = state;

      return { body: { receipt: receiptOf(entry) }, status: 200 };
    });

  const admission = (text: string, now: number) =>
    Effect.gen(function* admit() {
      const sent = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Sent)
      )(text);

      const live = lease !== undefined && Date.parse(lease.expiresAt) > now;

      const fenced =
        sent.leaseId !== undefined || sent.generation !== undefined;

      if (
        (live || fenced) &&
        !(
          live &&
          sent.leaseId === lease?.leaseId &&
          sent.generation === lease?.generation
        )
      ) {
        return {
          body: { error: "LeaseMismatch", message: "Send fence refused" },
          status: 409,
        };
      }

      if (
        issuer.unregisteredAtAdmission?.has(sent.envelope.aad.recipientDid) ===
        true
      ) {
        return { body: { error: "NotRegistered" }, status: 404 };
      }

      sends.push(sent.envelope);

      return {
        body: {
          ...issuer.behind?.get(sent.envelope.aad.recipientDid),
          receipt: {
            message: {
              messageId: sent.envelope.aad.messageId,
              senderDid: sent.envelope.aad.senderDid,
            },
            recipientDid: sent.envelope.aad.recipientDid,
            seq: sends.length,
            state: "accepted",
          },
        },
        status: 200,
      };
    });

  const documents = new Map<string, Schema.Json>();

  const waiting = (url: URL) =>
    Effect.gen(function* waitingPage() {
      const params = yield* Waiting.decodeParams([
        ...url.searchParams.entries(),
      ]);

      if (
        params.leaseId !== undefined &&
        (params.leaseId !== lease?.leaseId ||
          params.generation !== lease.generation)
      ) {
        return { body: { error: "LeaseMismatch" }, status: 409 };
      }

      const throughSeq =
        params.throughSeq ??
        Math.max(0, ...mails.map(({ event }) => event.seq));

      const rows = mails
        .filter(
          ({ event, state }) =>
            event.seq <= throughSeq &&
            (params.beforeSeq === undefined || event.seq < params.beforeSeq) &&
            (state === "accepted" ||
              state === "queued" ||
              state === "delivered")
        )
        .toReversed();

      const page = rows.slice(0, 2);

      const body = yield* Schema.decodeUnknownEffect(
        Schema.toType(Waiting.Output)
      )({
        listed: [],
        throughSeq,
        ...(rows.length > 2
          ? { nextBeforeSeq: page.at(-1)?.event.seq }
          : undefined),
        messages: page.map((row) => ({
          admissionSeq: row.event.seq,
          envelope: row.event.envelope,
          receipt: receiptOf(row),
        })),
      }).pipe(Effect.flatMap(Schema.encodeEffect(Waiting.Output)));

      return { body, status: 200 };
    });

  const answer = (nsid: string, url: URL, text: string) =>
    Effect.gen(function* route() {
      const now = yield* Clock.currentTimeMillis;

      if (nsid.endsWith(".list")) {
        return {
          body: yield* listing(url.searchParams),
          status: 200,
        };
      }

      if (nsid === Waiting.Method.nsid) {
        return yield* waiting(url);
      }

      if (nsid === Page.Method.nsid) {
        const id = url.searchParams.get("id");

        const rows = mails.flatMap((row) =>
          id === null || row.event.envelope.aad.messageId === id
            ? [
                {
                  admissionSeq: row.event.seq,
                  envelope: row.event.envelope,
                  receipt: receiptOf(row),
                },
              ]
            : []
        );

        const body = yield* Schema.decodeUnknownEffect(
          Schema.toType(Page.Output)
        )({
          events: [],
          latestSeq: Math.max(0, ...mails.map(({ event }) => event.seq)),
          ...(id === null ? undefined : { matchedId: id }),
          messages: id === null ? rows : rows.slice(0, 100),
        }).pipe(Effect.flatMap(Schema.encodeEffect(Page.Output)));

        return { body, status: 200 };
      }

      if (nsid.endsWith(".resolveLease")) {
        return lease === undefined
          ? { body: { error: "LeaseNotFound" }, status: 404 }
          : { body: { lease }, status: 200 };
      }

      if (nsid.endsWith(".acquireLease")) {
        return yield* acquisition(text, now);
      }

      if (nsid.endsWith(".renewLease")) {
        return yield* renewal(text, now);
      }

      if (nsid.endsWith(".releaseLease")) {
        lease = undefined;

        return { body: { released: true }, status: 200 };
      }

      if (nsid.endsWith(".deliver") || nsid.endsWith(".ack")) {
        return yield* settlement(
          text,
          nsid.endsWith(".ack") ? "acked" : "delivered"
        );
      }

      if (nsid.endsWith(".send")) {
        return yield* admission(text, now);
      }

      if (isDirectoryRequest(nsid)) {
        return yield* directoryAnswer(issuer, nsid, url, documents);
      }

      if (nsid.endsWith("attention.getPreferences")) {
        return { body: { prefs: attention.prefs }, status: 200 };
      }

      if (nsid.endsWith("attention.getStatus")) {
        return { body: { status: attention.status }, status: 200 };
      }

      if (nsid.endsWith("attention.putPreferences")) {
        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ prefs: Schema.Json }))
        )(text);

        attention.prefs = input.prefs;

        return { body: { prefs: attention.prefs }, status: 200 };
      }

      if (nsid.endsWith("attention.putStatus")) {
        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ status: Schema.Json }))
        )(text);

        attention.status = input.status;

        return { body: { status: attention.status }, status: 200 };
      }

      return { body: { error: "MailboxUnavailable" }, status: 503 };
    });

  const http = HttpClient.make((request) =>
    Effect.gen(function* mailbox() {
      const url = new URL(request.url);
      const nsid = url.pathname.replace("/xrpc/", "");
      const text = textOf(request);

      calls.push({
        body: yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Json)
        )(text),
        nsid,
      });

      const { body, status } = yield* answer(nsid, url, text);

      return HttpClientResponse.fromWeb(
        request,
        Response.json(body, { status })
      );
    }).pipe(Effect.orDie)
  );

  return { attention, calls, http, lease: () => lease, sends };
};

export interface Captured {
  readonly stderr: string[];
  readonly stdout: string[];
}

export const captured = (
  observe?: (line: string) => void
): Captured & {
  readonly console: Console.Console;
} => {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    console: {
      ...console,
      error: (...parts: readonly unknown[]) => {
        stderr.push(parts.join(" "));
      },
      log: (...parts: readonly unknown[]) => {
        observe?.(parts.join(" "));
        stdout.push(parts.join(" "));
      },
    },
    stderr,
    stdout,
  };
};

export const captureHeld = (out: ReturnType<typeof captured>) => {
  let buffer = "";

  return (text: string) =>
    Effect.sync(() => {
      buffer += text;

      if (buffer.endsWith("\n")) {
        out.console.log(buffer.trimEnd());
        buffer = "";
      }
    });
};

export const mailboxSocket = (announce = () => true) => {
  let active: EventTarget | undefined;

  const notify = () => {
    active?.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ seq: 1 }) })
    );
  };

  const layer = Layer.succeed(WebSocketPort, {
    connect: () => {
      const target = new EventTarget();
      active = target;

      return {
        addEventListener: (type, listener, options) => {
          target.addEventListener(type, listener, options);
        },
        close: () => {
          target.dispatchEvent(new Event("close"));
        },
        readyState: 1,
        removeEventListener: (type, listener) => {
          target.removeEventListener(type, listener);
        },
        send: () => {
          if (announce()) {
            queueMicrotask(notify);
          }
        },
      };
    },
  });

  return { layer, notify };
};

export const socketLayer = Layer.unwrap(
  Effect.sync(() => mailboxSocket().layer)
);

export const SECRET = "rat_king_fleet_agent_tester_identity";

export const seeded = (who: People) =>
  new Map([[SECRET, JSON.stringify(who.tester)]]);
