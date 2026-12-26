import { it } from "@effect/vitest";
import * as GetPreferences from "@rat-king/lexicon/attention.getPreferences";
import * as GetStatus from "@rat-king/lexicon/attention.getStatus";
import * as PutStatus from "@rat-king/lexicon/attention.putStatus";
import * as Pending from "@rat-king/lexicon/device.pendingPush";
import * as Register from "@rat-king/lexicon/device.register";
import * as Confirm from "@rat-king/lexicon/mailbox.confirmListing";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import * as Waiting from "@rat-king/lexicon/mailbox.listWaiting";
import * as Mark from "@rat-king/lexicon/mailbox.markRead";
import * as State from "@rat-king/lexicon/mailbox.waitingState";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { attentionRequest } from "../src/attention-http.ts";
import type { Bindings } from "../src/bindings.ts";
import { deviceRequest } from "../src/device-http.ts";
import type { FailureScope } from "../src/failure-log.ts";
import { inboxRequest } from "../src/inbox-http.ts";
import { trafficDid } from "../src/traffic-store.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 900, minimum: 1 }));

const did = (i: number) => `did:web:reader${i}.example.invalid`;

const stop = (): never => {
  throw new Error("fixture namespace unavailable");
};

const namespace = {
  get: stop,
  getByName: stop,
  idFromName: stop,
  idFromString: stop,
  jurisdiction: stop,
  newUniqueId: stop,
};

const env = (
  operator: string,
  mailbox: Bindings["MAILBOX"] = namespace
): Bindings => ({
  AUTH_TOKENS: namespace,
  MAILBOX: mailbox,
  OPERATOR_DIDS: JSON.stringify([operator]),
  SERVICE_DID: "did:web:fixture.example.invalid",
});

const get = (params: Record<string, string>) =>
  new Request(
    `https://api.example.invalid/?${new URLSearchParams(params).toString()}`
  );

const post = (body: string, contentType = "application/json; charset=utf-8") =>
  new Request("https://api.example.invalid/", {
    body,
    headers: { "content-type": contentType },
    method: "POST",
  });

const registration = (recipient: string, i: number) =>
  JSON.stringify({
    did: recipient,
    environment: "sandbox",
    token: `fixture-${i}`,
  });

const mark = (recipient: string, upToSeq: number) =>
  JSON.stringify({ recipientDid: recipient, upToSeq });

it.effect.prop(
  "unknown methods do not select a default inbox or device command",
  [n],
  ([i]) =>
    Effect.gen(function* explicitMethod() {
      const request = get({ recipientDid: did(i) });

      for (const invoke of [inboxRequest, deviceRequest]) {
        const fault = yield* invoke(
          request,
          env(did(i)),
          `fixture.unknown${i}`,
          did(i)
        ).pipe(Effect.flip);

        expect(fault).toMatchObject({ error: "InvalidRequest", status: 400 });
      }
    })
);

it.effect.prop(
  "read-only inbox and pending-push queries reject POST even when supplied a known recipient",
  [n],
  ([i]) =>
    Effect.gen(function* methodMismatch() {
      const request = post(JSON.stringify({ recipientDid: did(i) }));
      expect(
        yield* inboxRequest(
          request,
          env(did(i)),
          Page.Method.nsid,
          did(i)
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(
        yield* deviceRequest(
          request,
          env(did(i)),
          Pending.Method.nsid,
          did(i)
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
    })
);

it.effect.prop(
  "only operators may check a waiting letter, and a failed check never means absent",
  [n],
  ([i]) =>
    Effect.gen(function* statePolicy() {
      const recipientDid = did(i);
      const operator = did(i + 1);
      const health = did(i + 2);
      const seen: string[] = [];

      const bindings = {
        ...env(operator, {
          ...namespace,
          getByName: (name) => {
            seen.push(name);

            return stop();
          },
        }),
        HEALTH_READER_DIDS: JSON.stringify([health]),
      };

      const check = (issuer: string) =>
        inboxRequest(
          get({
            messageId: "3mxcx45mn7sey",
            recipientDid,
            senderDid: did(i + 3),
          }),
          bindings,
          State.Method.nsid,
          issuer
        ).pipe(Effect.flip);

      for (const issuer of [operator, health]) {
        for (const [method, request] of [
          [Waiting.Method.nsid, get({ recipientDid })],
          [
            Confirm.Method.nsid,
            post(
              JSON.stringify({
                exceptions: [],
                generation: 1,
                leaseId: "3mxcx45mn7sey",
                recipientDid,
                throughSeq: 0,
              })
            ),
          ],
        ] as const) {
          expect(
            yield* Effect.flip(inboxRequest(request, bindings, method, issuer))
          ).toMatchObject({ error: "Forbidden" });
        }
      }

      expect(yield* check(health)).toMatchObject({ error: "Forbidden" });
      expect(yield* check(recipientDid)).toMatchObject({ error: "Forbidden" });
      expect(seen).toEqual([]);
      expect(yield* check(operator)).toMatchObject({
        error: "MailboxUnavailable",
        status: 503,
      });
      expect(seen).toEqual([recipientDid]);
    })
);

it.effect.prop(
  "self-service inbox pagination uses the requested recipient and keeps transport failures typed",
  [n],
  ([i]) =>
    Effect.gen(function* inboxRecipient() {
      const recipient = did(i);
      const seen: string[] = [];

      const bindings = env(did(i + 1), {
        ...namespace,
        getByName: (name) => {
          seen.push(name);

          return stop();
        },
      });

      const fault = yield* inboxRequest(
        get({ afterSeq: String(i), recipientDid: recipient }),
        bindings,
        Page.Method.nsid,
        recipient
      ).pipe(Effect.flip);

      expect(seen).toEqual([recipient]);
      expect(fault).toMatchObject({ error: "MailboxUnavailable", status: 503 });
    })
);

it.effect.prop(
  "a nonparticipant is denied admission read before the edge contacts any mailbox",
  [n],
  ([i]) =>
    Effect.gen(function* participantEdge() {
      const contacted: string[] = [];
      const operator = did(i + 2);
      const recipientDid = did(i + 1);

      const bindings = env(operator, {
        ...namespace,
        getByName: (name) => {
          contacted.push(name);

          return stop();
        },
      });

      const denied = yield* inboxRequest(
        get({
          messageId: "3m7x2ka4xv22a",
          recipientDid,
          senderDid: did(i),
        }),
        bindings,
        Admission.Method.nsid,
        operator
      ).pipe(Effect.flip);

      expect(denied).toMatchObject({ error: "Forbidden", status: 403 });
      expect(contacted).toEqual([]);
    })
);

it.effect.prop(
  "a sender cannot route a participant admission read to the traffic cell",
  [n],
  ([i]) =>
    Effect.gen(function* rejectTrafficAdmission() {
      const senderDid = did(i);
      const requested: string[] = [];

      const bindings = env(senderDid, {
        ...namespace,
        getByName: (name) => {
          requested.push(name);

          return stop();
        },
      });

      const request = get({
        messageId: "3m7x2ka4xv22a",
        recipientDid: trafficDid,
        senderDid,
      });

      const denied = yield* inboxRequest(
        request,
        bindings,
        Admission.Method.nsid,
        senderDid
      ).pipe(Effect.flip);

      expect(denied).toMatchObject({ error: "Forbidden", status: 403 });
      expect(requested).toEqual([]);
    })
);

it.effect.prop(
  "mark-read requires the operator even if the caller owns the addressed inbox",
  [n],
  ([i]) =>
    Effect.gen(function* operatorOwnedRead() {
      const target = did(i);
      expect(
        yield* inboxRequest(
          post(mark(target, i)),
          env(did(i + 1)),
          Mark.Method.nsid,
          target
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "Forbidden", status: 403 });
    })
);

it.effect.prop(
  "mark-read understands a JSON media type with parameters but not an unrelated media type",
  [n],
  ([i]) =>
    Effect.gen(function* mediaType() {
      const operator = did(i);
      const binding = env(operator);
      const body = mark(did(i + 1), i);
      expect(
        yield* inboxRequest(
          post(body, "text/plain"),
          binding,
          Mark.Method.nsid,
          operator
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(
        yield* inboxRequest(
          post(body),
          binding,
          Mark.Method.nsid,
          operator
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "MailboxUnavailable" });
    })
);

it.effect.prop(
  "a scoped device grant does not turn the account owner into a pending-push operator",
  [n],
  ([i]) =>
    Effect.gen(function* pendingOperator() {
      const recipient = did(i);

      const denied = yield* deviceRequest(
        get({ recipientDid: recipient }),
        env(did(i + 1)),
        Pending.Method.nsid,
        recipient
      ).pipe(Effect.flip);

      expect(denied).toMatchObject({ error: "Forbidden", status: 403 });
    })
);

it.effect.prop(
  "device registration is assigned to the account holder even when another caller is an operator",
  [n],
  ([i]) =>
    Effect.gen(function* deviceOwner() {
      const issuer = did(i);

      const denied = yield* deviceRequest(
        post(registration(did(i + 1), i)),
        env(issuer),
        Register.Method.nsid,
        issuer
      ).pipe(Effect.flip);

      expect(denied).toMatchObject({ error: "Forbidden", status: 403 });
    })
);

it.effect.prop(
  "a device registration with an undecodable body is refused without accessing its binding",
  [n, Schema.Literals(["text/plain", "application/json"])],
  ([i, media]) =>
    Effect.gen(function* bodyValidation() {
      expect(
        yield* deviceRequest(
          post(`incomplete-${i}`, media),
          env(did(i)),
          Register.Method.nsid,
          did(i)
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest", status: 400 });
    })
);

it.effect.prop(
  "attention queries reject a wrong verb before recording a diagnostic recipient",
  [n, Schema.Literals(["status", "prefs"])],
  ([i, query]) =>
    Effect.gen(function* readVerb() {
      const method =
        query === "status" ? GetStatus.Method : GetPreferences.Method;

      const scope: FailureScope = { method: method.nsid };
      expect(
        yield* attentionRequest(
          post(JSON.stringify({ did: did(i) })),
          env(did(i)),
          method.nsid,
          did(i),
          scope
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(scope.recipient).toBeUndefined();
    })
);

it.effect.prop(
  "attention query validation does not record a diagnostic recipient for incomplete DID evidence",
  [n, Schema.Literals(["status", "prefs"])],
  ([i, query]) =>
    Effect.gen(function* missingRecipient() {
      const method =
        query === "status" ? GetStatus.Method : GetPreferences.Method;

      const scope: FailureScope = { method: method.nsid };
      expect(
        yield* attentionRequest(
          get({ did: `unqualified-${i}` }),
          env(did(i)),
          method.nsid,
          did(i),
          scope
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(scope.recipient).toBeUndefined();
    })
);

it.effect.prop(
  "attention reserves the internal traffic address without recording it as the recipient",
  [n, Schema.Literals(["status", "prefs"])],
  ([i, query]) =>
    Effect.gen(function* reservedTarget() {
      const method =
        query === "status" ? GetStatus.Method : GetPreferences.Method;

      const scope: FailureScope = { method: method.nsid };
      expect(
        yield* attentionRequest(
          get({ did: trafficDid }),
          env(did(i)),
          method.nsid,
          did(i),
          scope
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "Forbidden", status: 403 });
      expect(scope.recipient).toBeUndefined();
    })
);

it.effect.prop(
  "attention writes do not record recipient evidence when the typed update is incomplete",
  [n, Schema.Literals(["application/json", "text/plain"])],
  ([i, media]) =>
    Effect.gen(function* untypedWrite() {
      const method = PutStatus.Method.nsid;
      const scope: FailureScope = { method };
      expect(
        yield* attentionRequest(
          post(JSON.stringify({ did: did(i) }), media),
          env(did(i)),
          method,
          did(i),
          scope
        ).pipe(Effect.flip)
      ).toMatchObject({ error: "InvalidRequest" });
      expect(scope.recipient).toBeUndefined();
    })
);
