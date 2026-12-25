/* oxlint-disable typescript/promise-function-async -- The runtime owns the Promise returned by Worker fetch and Effect adapters. */
import { canonical } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as Deliver from "@rat-king/lexicon/mailbox.deliver";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import { Clock, DateTime, Effect, Schema } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { flow } from "effect/Function";
import { HttpClient } from "effect/http";

import { importSigning } from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { base64url, serviceToken } from "../../src/auth.ts";
import type { Bindings } from "../../src/bindings.ts";
import { tid } from "../../src/tid.ts";
import worker, { Mailbox as ProductionMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

const unregisteredDid = "did:web:unregistered.example.invalid";

export class Mailbox extends ProductionMailbox {
  override inbox(nsid: string, input: string, issuer: string) {
    if (this.ctx.id.name === unregisteredDid) {
      throw new TestFailure({
        message: "An outgoing read reached an unregistered recipient's cell",
      });
    }

    return super.inbox(nsid, input, issuer);
  }

  prepareWakeProbe() {
    this.ctx.storage.sql.exec(
      "CREATE TABLE fixture_wakes (id INTEGER PRIMARY KEY)"
    );
  }

  wake() {
    this.ctx.storage.sql.exec("INSERT INTO fixture_wakes DEFAULT VALUES");
  }

  wakeCount() {
    return [...this.ctx.storage.sql.exec("SELECT id FROM fixture_wakes")]
      .length;
  }

  leaveUnread(lastAckAt: string, recordedAt: string) {
    this.ctx.storage.sql.exec(
      "UPDATE messages SET value=json_set(value,'$.admission.recordedAt',?)",
      recordedAt
    );
    this.ctx.storage.sql.exec(
      "UPDATE metadata SET value=? WHERE key='lastAckAt'",
      lastAckAt
    );
  }

  seedDelegatedCopy(senderDid: string, messageId: string, row: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
      senderDid,
      messageId,
      row
    );
  }
}

interface FixtureBindings extends Omit<Bindings, "MAILBOX"> {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

type TestIdentity = Effect.Success<ReturnType<typeof identity>>;

const calls = (env: Bindings) =>
  Effect.fn("Test.authenticatedMailboxCall")(function* call(
    caller: TestIdentity,
    nsid: string,
    options: {
      readonly query?: Admission.ParamsValue;
      readonly input?: Schema.Json;
      readonly tokenMethod?: string;
    } = {}
  ) {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

    const token = yield* serviceToken(
      {
        aud: `${env.SERVICE_DID}#mailbox`,
        exp: now + 60,
        iat: now,
        iss: caller.did,
        jti: uuidV4Unsafe(),
        lxm: options.tokenMethod ?? nsid,
      },
      yield* importSigning(caller),
      `${caller.did}#atproto`
    );

    const url = new URL(`/xrpc/${nsid}`, "https://mail.example.invalid");

    if (options.query !== undefined) {
      url.search = new URLSearchParams([
        ...(yield* Admission.encodeParams(options.query)),
      ]).toString();
    }

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const request = new Request(
      url,
      options.input === undefined
        ? { headers }
        : {
            body: JSON.stringify(options.input),
            headers,
            method: "POST",
          }
    );

    const response = yield* Effect.promise(() => worker.fetch(request, env));

    const body = yield* Effect.promise(response.json.bind(response)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
    );

    return {
      body,
      headers: [...response.headers.entries()].toSorted((a, b) =>
        a[0].localeCompare(b[0])
      ),
      noStore: response.headers.get("cache-control") === "no-store",
      status: response.status,
    };
  });

const readerBehind = Effect.fn("Test.readerBehind")(function* readerBehind({
  call,
  guest,
  hosted,
  now,
  recipientDoc,
  sender,
  serviceDid,
}: {
  readonly call: ReturnType<typeof calls>;
  readonly guest: TestIdentity;
  readonly hosted: DurableObjectStub<Mailbox>;
  readonly now: number;
  readonly recipientDoc: Effect.Success<ReturnType<typeof document>>;
  readonly sender: TestIdentity;
  readonly serviceDid: string;
}) {
  const quietly = Effect.fn("Test.quietSend")(function* quietly(
    caller: TestIdentity
  ) {
    const client = yield* prepare({
      endpoint: "https://mail.example.invalid",
      own: yield* ownIdentity(caller),
      peers: [recipientDoc],
      serviceDid,
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("fixture must never dial HTTP"))
      )
    );

    const response = yield* call(caller, Send.Method.nsid, {
      input: yield* Schema.encodeUnknownEffect(Send.Input)({
        envelope: yield* client.seal(recipientDoc.id, "a copy", {
          encrypt: true,
        }),
        wakeReason: "cc",
        woke: false,
      }),
    });

    return yield* Schema.decodeUnknownEffect(Send.Output)(response.body);
  });

  const prompt = yield* quietly(sender);

  const hoursAgo = (hours: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(now - hours * 3_600_000));

  const behindSince = hoursAgo(9);

  yield* Effect.promise(() => hosted.leaveUnread(behindSince, hoursAgo(8)));
  const outside = yield* quietly(guest);
  const ours = yield* quietly(sender);

  yield* assert(
    prompt.quietWaiting === undefined &&
      outside.quietWaiting === undefined &&
      outside.lastAckAt === undefined &&
      ours.quietWaiting === 2 &&
      ours.lastAckAt === behindSince,
    "Only our own names may learn how far behind a reader is"
  );
});

export default {
  test: flow(
    Effect.fn("Test.admissionReadHttp")(function* admissionReadHttp(
      ...[, bindings]: readonly [controller: unknown, env: FixtureBindings]
    ) {
      const sender = yield* identity("did:web:sender.example.invalid");
      const recipient = yield* identity("did:web:recipient.example.invalid");
      const operator = yield* identity("did:web:operator.example.invalid");
      const delegate = yield* identity("did:web:delegate.example.invalid");
      const guest = yield* identity("did:web:guest.partner.invalid");
      const recipientDoc = yield* document(recipient);

      yield* Effect.promise(() =>
        bindings.MAILBOX.getByName(recipient.did).storeDocument(
          JSON.stringify(recipientDoc)
        )
      );

      const hosted = bindings.MAILBOX.getByName(recipient.did);
      yield* Effect.promise(() => hosted.prepareWakeProbe());

      const env = {
        ...bindings,
        AGENT: { getByName: (did: string) => bindings.MAILBOX.getByName(did) },
        DID_DOCUMENTS: JSON.stringify([
          yield* document(sender),
          recipientDoc,
          yield* document(operator),
          yield* document(delegate),
          yield* document(guest),
        ]),
        HOSTED_AGENTS: JSON.stringify([recipient.did]),
        OPERATOR_DIDS: JSON.stringify([operator.did]),
      };

      const call = calls(env);

      const mail = yield* prepare({
        endpoint: "https://mail.example.invalid",
        own: yield* ownIdentity(sender),
        peers: [recipientDoc],
        serviceDid: env.SERVICE_DID,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("fixture must never dial HTTP"))
        )
      );

      const envelope = yield* mail.seal(recipient.did, "opaque fixture", {
        encrypt: true,
      });

      const ref = yield* Schema.decodeEffect(Admission.Params)({
        messageId: envelope.aad.messageId,
        recipientDid: envelope.aad.recipientDid,
        senderDid: envelope.aad.senderDid,
      });

      const absent = yield* Schema.decodeEffect(Admission.Params)({
        ...ref,
        messageId: tid(1_800_000_000_000, 0),
      });

      const input = yield* Schema.encodeUnknownEffect(Send.Input)({ envelope });

      const unsafe = yield* call(sender, Send.Method.nsid, {
        input: {
          ...input,
          envelope: {
            ...input.envelope,
            aad: { ...input.envelope.aad, "a\\b": 1 },
          },
        },
      });

      yield* assert(
        unsafe.status === 400 && !JSON.stringify(unsafe.body).includes("\\"),
        "A field name that JSON must escape was accepted or repeated"
      );

      const send = yield* call(sender, Send.Method.nsid, { input });

      yield* assert(send.status === 200, `Fixture send failed: ${send.status}`);
      const first = yield* Schema.decodeUnknownEffect(Send.Output)(send.body);
      yield* assert(
        (yield* Effect.promise(() => hosted.wakeCount())) === 1,
        "First admission did not wake the hosted agent once"
      );
      const expected = base64url(canonical(envelope));

      const checkRead = Effect.fn("Test.assertAdmissionRead")(
        function* checkRead(caller: TestIdentity) {
          const read = yield* call(caller, Admission.Method.nsid, {
            query: ref,
          });

          yield* assert(
            read.status === 200 && read.noStore,
            "Participant read was not private and successful"
          );

          const body = yield* Schema.decodeUnknownEffect(Admission.Output)(
            read.body
          );

          yield* assert(
            Object.keys(body).length === 2 &&
              body.admittedAt === first.receipt.recordedAt &&
              base64url(body.envelopeBytes) === expected,
            "Read was not the original opaque admission"
          );
        }
      );

      yield* checkRead(sender);
      yield* checkRead(recipient);

      const denied = yield* call(operator, Admission.Method.nsid, {
        query: ref,
      });

      const deniedMissing = yield* call(operator, Admission.Method.nsid, {
        query: absent,
      });

      const forbidden = yield* Schema.decodeUnknownEffect(Admission.ErrorBody)(
        denied.body
      );

      yield* assert(
        denied.status === 403 &&
          deniedMissing.status === 403 &&
          forbidden.error === "Forbidden" &&
          JSON.stringify(denied.headers) ===
            JSON.stringify(deniedMissing.headers) &&
          JSON.stringify(denied.body) === JSON.stringify(deniedMissing.body),
        "Operator learned whether another party's admission exists"
      );

      const mismatch = yield* call(sender, Admission.Method.nsid, {
        query: ref,
        tokenMethod: Send.Method.nsid,
      });

      yield* assert(
        mismatch.status === 401,
        "Token for the send method authorized admission read"
      );

      const missing = yield* call(sender, Admission.Method.nsid, {
        query: absent,
      });

      const absentBody = yield* Schema.decodeUnknownEffect(Admission.ErrorBody)(
        missing.body
      );

      yield* assert(
        missing.status === 404 && absentBody.error === "AdmissionNotFound",
        "Participant read did not distinguish absence"
      );

      const unregistered = yield* Schema.decodeEffect(Admission.Params)({
        ...ref,
        recipientDid: unregisteredDid,
      });

      const projected = calls({ ...env, NAME_STATE_VIEWS: "projected" });

      const rejected = yield* projected(sender, Admission.Method.nsid, {
        query: unregistered,
      });

      const rejection = yield* Schema.decodeUnknownEffect(Admission.ErrorBody)(
        rejected.body
      );

      yield* assert(
        rejected.status === 404 && rejection.error === "AdmissionNotFound",
        "The outgoing read did not reject before contacting an unregistered recipient"
      );

      const copyRef = yield* Schema.decodeEffect(Admission.Params)({
        ...ref,
        messageId: tid(1_800_000_000_000, 1),
        recipientDid: delegate.did,
      });

      const copyAdmission = {
        ...first.receipt,
        delegatedFor: recipient.did,
        message: { messageId: copyRef.messageId, senderDid: sender.did },
        originalId: ref.messageId,
        recipientDid: delegate.did,
      };

      const stored = JSON.stringify({
        admission: copyAdmission,
        canonicalBytes: expected,
        current: copyAdmission,
        envelope: yield* Schema.encodeEffect(Defs.EncryptedEnvelope)(envelope),
      });

      yield* Effect.promise(() =>
        bindings.MAILBOX.getByName(delegate.did).seedDelegatedCopy(
          sender.did,
          copyRef.messageId,
          stored
        )
      );

      const copy = yield* call(delegate, Admission.Method.nsid, {
        query: copyRef,
      });

      const copyError = yield* Schema.decodeUnknownEffect(Admission.ErrorBody)(
        copy.body
      );

      yield* assert(
        copy.status === 404 && copyError.error === "AdmissionNotFound",
        "A delegated copy was not refused as a non-original admission"
      );

      const now = yield* Clock.currentTimeMillis;

      const lease = yield* call(recipient, Acquire.Method.nsid, {
        input: {
          did: recipient.did,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#pi",
            sessionId: "admission-read-fixture",
          },
        },
      });

      const {
        lease: { generation, leaseId },
      } = yield* Schema.decodeUnknownEffect(Acquire.Output)(lease.body);

      const { messageId, senderDid } = first.receipt.message;

      const custody = {
        generation,
        leaseId,
        message: { messageId, senderDid },
        recipientDid: recipient.did,
      };

      const delivered = yield* call(recipient, Deliver.Method.nsid, {
        input: custody,
      });

      const delivery = yield* Schema.decodeUnknownEffect(Deliver.Output)(
        delivered.body
      );

      yield* assert(
        delivery.receipt.state === "delivered" &&
          delivery.receipt.recordedAt !== first.receipt.recordedAt,
        "Fixture did not advance custody and its timestamp"
      );
      yield* checkRead(sender);
      yield* checkRead(recipient);

      const acked = yield* call(recipient, Ack.Method.nsid, { input: custody });
      const ack = yield* Schema.decodeUnknownEffect(Ack.Output)(acked.body);
      yield* assert(
        ack.receipt.state === "acked",
        "Fixture did not acknowledge the message"
      );
      yield* checkRead(sender);
      yield* checkRead(recipient);

      const retry = yield* call(sender, Send.Method.nsid, { input });
      yield* assert(retry.status === 200, "Identical retry did not succeed");

      const wakes = yield* Effect.promise(() => hosted.wakeCount());
      const attempts = yield* Effect.promise(() => hosted.wakeEvidence());

      yield* assert(
        wakes === 1 &&
          attempts.length === 1 &&
          attempts[0]?.outcome === "accepted" &&
          attempts[0]?.sender === senderDid &&
          attempts[0]?.tid === messageId,
        `Expected one hosted wake and one recorded attempt after replay, got ${wakes} wakes, ${attempts.length} rows, first outcome ${JSON.stringify(attempts[0]?.outcome)}`
      );
      yield* assert(
        JSON.stringify(retry.body) === JSON.stringify(send.body),
        "An exact retry changed the public send response"
      );

      const conflict = yield* call(sender, Send.Method.nsid, {
        input: yield* Schema.encodeUnknownEffect(Send.Input)({
          envelope: { ...envelope, ciphertext: new Uint8Array([1]) },
        }),
      });

      yield* assert(
        conflict.status === 409,
        "Same-key retry with different bytes did not conflict"
      );
      yield* checkRead(sender);
      yield* checkRead(recipient);

      yield* readerBehind({
        call,
        guest,
        hosted,
        now,
        recipientDoc,
        sender,
        serviceDid: env.SERVICE_DID,
      });
    }),
    Effect.scoped,
    Effect.runPromise
  ),
};
