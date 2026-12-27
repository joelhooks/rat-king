/* oxlint-disable typescript/promise-function-async -- Fake DO RPC adapters return promises directly. */
import { it } from "@effect/vitest";
import {
  canonical,
  canonicalDecode,
  plaintextSuite,
} from "@rat-king/envelope/canonical";
import { seal } from "@rat-king/envelope/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import { Array, Effect, Layer, Match, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  payload,
  recipientDid,
  senderDid,
  testKeys,
} from "../../../packages/envelope/test/helpers.ts";
import { resolveAgentKey } from "../src/agent-key.ts";
import {
  documentsLayer,
  ISSUER_CALL_TIMEOUT_MILLIS,
} from "../src/documents.ts";
import { Caller, handlersLayer } from "../src/mailbox.ts";
import { documents, testStore, unleasedSender } from "./helpers.ts";

const NoAnswer = Schema.Literals([
  "check hangs",
  "check fails",
  "directory hangs",
  "directory fails",
  "mailbox fails",
  "document unreadable",
]);

const Refusal = Schema.Literals([
  "sender unregistered",
  "document gone",
  "key gone",
  "key revoked",
  "key replaced",
  "key unusable",
]);

const Answer = Schema.Union([NoAnswer, Refusal, Schema.Literal("key found")]);

type AnswerValue = typeof Answer.Type;

const Letter = Schema.Literals(["signed", "forged", "names another's key"]);

const never = <A>() => Promise.race<A>([]);

const unavailable = "503 MailboxUnavailable";

const invalid = "400 Invalid plaintext signature";

const accepted = "accepted";

const settled = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.raceFirst(
      TestClock.adjust(ISSUER_CALL_TIMEOUT_MILLIS).pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep(1))),
        Effect.forever
      )
    )
  );

const world = Effect.fn("Test.keyLookupWorld")(function* keyLookupWorld(
  lookedUp: "recipient" | "sender"
) {
  const keys = yield* testKeys();
  const stranger = yield* testKeys();
  const next = yield* testKeys();

  const known = yield* documents(
    keys.sender.publicKey,
    keys.recipient.publicKey
  );

  const replaced = yield* documents(
    next.sender.publicKey,
    next.recipient.publicKey
  );

  const did = lookedUp === "sender" ? senderDid : recipientDid;
  const own = known.filter(({ id }) => id === did);
  let answer: AnswerValue = "key found";

  const read = () =>
    Match.value(answer)
      .pipe(
        Match.when("document gone", () => []),
        Match.when("key gone", () =>
          own.map((document) => ({ ...document, verificationMethod: [] }))
        ),
        Match.when("key revoked", () =>
          own.map((document) => ({
            ...document,
            authentication: [],
            keyAgreement: [],
          }))
        ),
        Match.when("key replaced", () =>
          replaced.filter(({ id }) => id === did)
        ),
        Match.when("key unusable", () =>
          own.map((document) => ({
            ...document,
            verificationMethod: document.verificationMethod.map((method) => ({
              ...method,
              publicKeyJwk: { ...method.publicKeyJwk, x: "AA" },
            })),
          }))
        ),
        Match.orElse(() => own)
      )
      .map((document) => JSON.stringify(document))
      .at(0);

  const env = () => ({
    DID_DOCUMENTS: JSON.stringify(known.filter(({ id }) => id !== did)),
    ISSUER: {
      getByName: () => ({
        backfillDirectoryDocument: () => Promise.resolve("present"),
        directoryBootstrap: () =>
          Match.value(answer).pipe(
            Match.when("check hangs", () => never<boolean>()),
            Match.when("check fails", () =>
              Promise.reject<boolean>(new Error("issuer down"))
            ),
            Match.orElse(() => Promise.resolve(false))
          ),
        directoryDocument: () =>
          Match.value(answer).pipe(
            Match.when("directory hangs", () => never<string | undefined>()),
            Match.when("directory fails", () =>
              Promise.reject<string | undefined>(new Error("issuer down"))
            ),
            Match.orElse(() =>
              Promise.resolve(
                answer === "sender unregistered"
                  ? new Map<string, string>().get(did)
                  : JSON.stringify(own[0])
              )
            )
          ),
      }),
    },
    MAILBOX: {
      getByName: () => ({
        registeredDocument: () =>
          answer === "mailbox fails"
            ? Promise.reject<string | undefined>(new Error("cell reset"))
            : Promise.resolve(answer === "document unreadable" ? "{" : read()),
      }),
    },
    NAME_STATE_VIEWS: "names",
  });

  const storage = yield* testStore;

  return {
    agentKey: (now: AnswerValue) => {
      answer = now;

      return settled(
        resolveAgentKey(env())(
          senderDid,
          `${senderDid}#atproto`,
          "authentication"
        ).pipe(
          Effect.match({
            onFailure: ({ _tag }) => _tag,
            onSuccess: () => "key found",
          })
        )
      );
    },
    envelope: (letter: typeof Letter.Type) =>
      Effect.gen(function* write() {
        const { aad, body } = payload();

        const envelope = yield* seal({
          payload: yield* Schema.decodeUnknownEffect(
            Schema.toType(Defs.SigningPayload)
          )({ aad, body, suite: plaintextSuite, version: 1 }),
          recipientKey: keys.recipient.publicKey,
          recipientKeyId: aad.recipientKeyId,
          signingKey: (letter === "forged" ? stranger : keys).sender.privateKey,
          signingKeyId: `${senderDid}#atproto`,
        });

        if (letter !== "names another's key") {
          return envelope;
        }

        const signed = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.SignedMessage)
        )(yield* canonicalDecode(envelope.ciphertext));

        return {
          ...envelope,
          ciphertext: canonical({
            ...signed,
            appSignature: {
              ...signed.appSignature,
              keyId: `${recipientDid}#atproto`,
            },
          }),
        };
      }),
    kept: () => [...storage.sql.exec("SELECT tid FROM messages")].length,
    send: (envelope: Defs.EncryptedEnvelopeValue, now: AnswerValue) => {
      answer = now;

      return settled(
        MailboxHandlers.use((mailbox) => mailbox.send({ envelope })).pipe(
          Effect.match({
            onFailure: ({ message, status }) => `${status} ${message}`,
            onSuccess: ({ receipt }) => receipt.state,
          }),
          Effect.provide(
            handlersLayer.pipe(
              Layer.provide(unleasedSender),
              Layer.provide(storage.layer),
              Layer.provide(documentsLayer(env())),
              Layer.provide(Layer.succeed(Caller, { did: senderDid }))
            )
          )
        )
      );
    },
  };
});

const verdict = (letter: typeof Letter.Type, answer: AnswerValue) => {
  if (letter === "names another's key") {
    return invalid;
  }

  if (Schema.is(NoAnswer)(answer)) {
    return unavailable;
  }

  return letter === "signed" && answer === "key found" ? accepted : invalid;
};

it.effect.prop(
  "a signed letter whose sender's key could not be looked up is answered 503 and kept nowhere, a key the directory denies or a signature that does not fit is 400, and only a checked letter is stored",
  [Letter, Schema.Array(Answer).check(Schema.isMaxLength(4))],
  ([letter, answers]) =>
    Effect.gen(function* keyLookups() {
      const { envelope, kept, send } = yield* world("sender");
      const sent = yield* envelope(letter);
      let stored = false;

      for (const answer of Array.append(answers, "key found" as const)) {
        const outcome = yield* send(sent, answer);

        expect(outcome).toBe(stored ? accepted : verdict(letter, answer));
        stored ||= outcome === accepted;
        expect(kept()).toBe(stored ? 1 : 0);
      }

      expect(stored).toBe(letter === "signed");
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 100 } }
);

it.effect.prop(
  "a letter whose recipient's key could not be looked up is answered 503 and is accepted once the directory answers",
  [NoAnswer],
  ([answer]) =>
    Effect.gen(function* recipientLookups() {
      const { envelope, kept, send } = yield* world("recipient");
      const sent = yield* envelope("signed");

      expect(yield* send(sent, answer)).toBe(unavailable);
      expect(kept()).toBe(0);
      expect(yield* send(sent, "key found")).toBe(accepted);
      expect(kept()).toBe(1);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a hosted agent is told apart whether a sender's key is refused or could not be looked up",
  [Answer],
  ([answer]) =>
    Effect.gen(function* agentLookups() {
      const { agentKey } = yield* world("sender");
      const found = answer === "key found" || answer === "key replaced";
      const refused = found ? "key found" : "EnvelopeFailure";

      expect(yield* agentKey(answer)).toBe(
        Schema.is(NoAnswer)(answer) ? "HarnessFailure" : refused
      );
    }).pipe(Effect.scoped)
);
