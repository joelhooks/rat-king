import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { EnvelopeFailure, openPlaintext } from "@rat-king/envelope";
import { canonical } from "@rat-king/envelope/canonical";
import { Transport } from "@rat-king/lexicon/transport";
import {
  base64url,
  DidResolver,
  Document,
  documentResolver,
} from "@rat-king/mailbox-client/auth";
import { Identity, signingFor } from "@rat-king/mailbox-client/identity";
import type { RuntimeIdentity } from "@rat-king/mailbox-client/identity";
import { transportLayer } from "@rat-king/mailbox-client/transport";
import { Settings, settingsLayer } from "@rat-king/ratking-client/config";
import { bindScopedDeskSigner } from "@rat-king/ratking-client/desk-signer-client";
import { readDirectoryEntries } from "@rat-king/ratking-client/directory";
import { signerSelection } from "@rat-king/ratking-client/identity";
import { AgentName, canonicalName } from "@rat-king/ratking-client/name";
import {
  locateIdentitySecret,
  SecretStore,
  secretStoreLayer,
} from "@rat-king/ratking-client/secrets";
import {
  Clock,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { approvalMail } from "../src/approval-mail.ts";
import type { ApprovalMailboxConfig } from "../src/approval-mail.ts";
import { matchesAsk } from "../src/consent-payload.ts";
import {
  approvalMillis,
  askText,
  ChallengeSchema,
} from "../src/countersign.ts";
import { hashMessage } from "../src/host.ts";

class PreviewFailure extends Schema.TaggedError<
  PreviewFailure,
  { readonly brand: unique symbol }
>()("PreviewFailure", { reason: Schema.String }) {}

const refuse = (reason: string) => new PreviewFailure({ reason });

const action = "TEST: tap Cancel, do not send";

export const previewAsk = Effect.fn("T3Door.phonePreviewAsk")(
  function* previewAsk(
    transport: Transport["Service"],
    config: ApprovalMailboxConfig,
    mode: "--dry-run" | "--send"
  ) {
    if (config.deskDid === config.phonePin.id) {
      return yield* refuse(
        "The desk and paired phone must have distinct DIDs; nothing sent."
      );
    }

    const mail = approvalMail(transport, config);

    const authority = yield* mail.authority.pipe(
      Effect.mapError(() =>
        refuse("Fresh desk or phone registry lookup failed; nothing sent.")
      )
    );

    if (
      base64url(canonical(authority.phone)) !==
      base64url(canonical(authority.phonePin))
    ) {
      return yield* refuse(
        "The registered phone document differs from the paired pin; nothing sent."
      );
    }

    const issuedAt = yield* Clock.currentTimeMillis;
    const syntheticId = `preview-only-${base64url(crypto.getRandomValues(new Uint8Array(16)))}`;

    const challenge = yield* Schema.decodeEffect(ChallengeSchema)({
      action,
      issuedAt,
      messageId: syntheticId,
      sha256: hashMessage(action),
      threadId: syntheticId,
    });

    const { envelope } = yield* mail.prepare(
      challenge,
      "no-customer-data",
      authority
    );

    const { messageId, recipientDid, senderDid } = envelope.aad;

    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(issuedAt + approvalMillis)
    );

    const verified = yield* Effect.gen(function* verify() {
      const resolver = yield* DidResolver;

      return yield* openPlaintext(envelope, (did, keyId) =>
        resolver
          .resolve(did, keyId, "authentication")
          .pipe(
            Effect.mapError(
              () => new EnvelopeFailure({ reason: "Unauthorized signing key" })
            )
          )
      );
    }).pipe(
      Effect.provide(
        documentResolver((did) =>
          Effect.succeed(did === authority.desk.id ? authority.desk : undefined)
        )
      ),
      Effect.mapError(() =>
        refuse(
          "The prepared ask is not valid signed plaintext from the registered desk; nothing sent."
        )
      )
    );

    if (
      senderDid !== config.deskDid ||
      recipientDid !== config.phonePin.id ||
      envelope.aad.expiresAt !== expiresAt ||
      !matchesAsk(
        new TextDecoder().decode(verified.body),
        askText(challenge),
        action
      )
    ) {
      return yield* refuse(
        "The prepared ask does not match the exact preview; nothing sent."
      );
    }

    if (mode === "--send") {
      yield* mail
        .send(envelope)
        .pipe(
          Effect.mapError(() =>
            refuse(
              `No accepted receipt for ${messageId}. Check admission by this ID before retrying; delivery may have succeeded.`
            )
          )
        );
    }

    return { action, expiresAt, messageId };
  }
);

export const existingDeskIdentity = Effect.fn("T3Door.previewDeskIdentity")(
  function* existingDeskIdentity(name: string) {
    const { directory, reserved } = yield* Settings;
    const entries = yield* readDirectoryEntries(directory);
    const did = reserved[name]?.did ?? entries[name]?.did;

    if (canonicalName(reserved, name) !== name || did === undefined) {
      return yield* refuse(
        "The canonical desk name must already be bound in this Pi's Rat King config or directory; nothing sent."
      );
    }

    const selection = yield* signerSelection(name);

    if (selection.required) {
      if (Option.isNone(selection.fd)) {
        return yield* refuse(
          "This desk requires an inherited signer grant; use an approved launch, not a key copy."
        );
      }

      return yield* bindScopedDeskSigner(selection.fd.value, name, did).pipe(
        Effect.mapError(() =>
          refuse(
            "The inherited signer grant did not bind the desk; nothing sent."
          )
        )
      );
    }

    const store = yield* SecretStore;
    const { held, secret } = yield* locateIdentitySecret(name);

    if (!held) {
      return yield* refuse(
        "No existing identity lease for this desk; nothing sent."
      );
    }

    const leased = yield* store.lease(secret);

    const identity = yield* Schema.decodeEffect(
      Schema.fromJsonString(Identity)
    )(Redacted.value(leased));

    if (identity.did !== did) {
      return yield* refuse(
        "The leased desk identity does not match the existing name binding; nothing sent."
      );
    }

    return identity;
  }
);

export const previewTransportLayer = (
  endpoint: string,
  serviceDid: string,
  identity: RuntimeIdentity
) =>
  transportLayer(
    endpoint,
    `${serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
    identity
  );

const run = Effect.fn("T3Door.runPhonePreviewAsk")(function* run(
  mode: "--dry-run" | "--send",
  name: string,
  pinFile: string,
  phoneDid: string
) {
  const deskName = yield* Schema.decodeEffect(AgentName)(name);
  const fs = yield* FileSystem.FileSystem;

  const phonePin = yield* Schema.decodeEffect(Schema.fromJsonString(Document))(
    yield* fs.readFileString(pinFile)
  );

  if (phonePin.id !== phoneDid) {
    return yield* refuse(
      "The pin does not name the expected phone DID; nothing sent."
    );
  }

  const settings = yield* Settings;
  const identity = yield* existingDeskIdentity(deskName);

  const config = {
    deskDid: identity.did,
    deskName,
    phonePin,
    signer: yield* signingFor(identity),
    signingKeyId: `${identity.did}#atproto`,
  };

  const output = yield* Transport.use((transport) =>
    previewAsk(transport, config, mode)
  ).pipe(
    Effect.provide(
      previewTransportLayer(settings.endpoint, settings.serviceDid, identity)
    ),
    Effect.provideService(FetchHttpClient.RequestInit, {
      cache: "no-store",
      redirect: "error",
    })
  );

  return yield* Console.log(JSON.stringify(output));
});

const main = Effect.gen(function* phonePreviewAsk() {
  const [mode, name, pinFile, phoneDid, ...extra] = process.argv.slice(2);

  if (
    (mode !== "--dry-run" && mode !== "--send") ||
    name === undefined ||
    pinFile === undefined ||
    phoneDid === undefined ||
    extra.length !== 0
  ) {
    return yield* refuse(
      "Usage: node packages/pi-t3-door/scripts/phone-preview-ask.ts (--dry-run|--send) DESK_NAME PHONE_PIN_FILE EXPECTED_PHONE_DID"
    );
  }

  return yield* run(mode, name, pinFile, phoneDid).pipe(
    Effect.scoped,
    Effect.provide(
      secretStoreLayer.pipe(
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, FetchHttpClient.layer)
        )
      )
    )
  );
});

const reportFailure = (error: Effect.Error<typeof main>) =>
  Console.error(
    Schema.is(PreviewFailure)(error)
      ? error.reason
      : "Preview preflight failed; check this desk's Rat King config, existing identity, and phone pin. No send attempted."
  );

if (import.meta.main) {
  NodeRuntime.runMain(main.pipe(Effect.tapError(reportFailure)), {
    disableErrorReporting: true,
  });
}
