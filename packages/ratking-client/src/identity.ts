/* oxlint-disable typescript/promise-function-async -- Private WebCrypto generation stays on this host. */
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import type { PeerDocument } from "@rat-king/mailbox-client";
import { Identity, PrivateJwk } from "@rat-king/mailbox-client/identity";
import type { RuntimeIdentity } from "@rat-king/mailbox-client/identity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Settings } from "./config.ts";
import { bindDeskSigner, signerFd } from "./desk-signer-client.ts";
import {
  Directory,
  readDirectoryEntries,
  writePrivateJson,
} from "./directory.ts";
import { reasonOf } from "./errors.ts";
import { forkName } from "./fork.ts";
import type { ForkIdentity, ForkParent } from "./fork.ts";
import { Issuer } from "./issuer.ts";
import { withLock } from "./lock.ts";
import {
  AgentName,
  canonicalName,
  deriveName,
  didFor,
  isReserved,
  scriptSecretName,
} from "./name.ts";
import type { OwnName } from "./name.ts";
import type { FlushReport } from "./outbox.ts";
import type { ReaderState } from "./ratking.ts";
import { locateIdentitySecret, SecretStore } from "./secrets.ts";
import type { ShownBy } from "./shared-id.ts";
import type { WaitingList } from "./waiting-list.ts";

export class IdentityError extends Schema.TaggedError<IdentityError>()(
  "IdentityError",
  { reason: Schema.String }
) {}

export interface SessionFacts {
  readonly showWaiting?: (list: WaitingList) => Effect.Effect<boolean>;
  readonly session: string;
  readonly disabled?: boolean;
  readonly fork?: ForkIdentity | undefined;
  readonly parent?: typeof ForkParent.Type | undefined;
  readonly pid: number;
  readonly env: Option.Option<string>;
  readonly pane: Option.Option<string>;
  readonly label?: () => Option.Option<string>;
  readonly alive: (pid: number) => boolean;
  readonly ancestors?: () => readonly number[];
  readonly nameless?: boolean;
  readonly derived?: boolean;
  readonly via?: () => string;
  readonly reads?: boolean;
  readonly successor?: boolean;
  readonly t3Thread?:
    | { readonly thread: string; readonly cwd: string }
    | undefined;
  readonly succeeds?: string | undefined;
  readonly owner?: Option.Option<string>;
  readonly restartGate?: string | undefined;
  readonly onState?: (reader: ReaderState) => void;
  readonly onOutbox?: (report: FlushReport) => void;
  readonly shownBy?: ShownBy;
}

const Claims = Schema.Record(
  AgentName,
  Schema.Struct({ pid: Schema.Int, session: Schema.String })
);

const Pair = Schema.Struct({
  privateKey: Schema.instanceOf(CryptoKey),
  publicKey: Schema.instanceOf(CryptoKey),
});

const generateKey = Effect.fn("RatKing.generateKey")(function* generateKey(
  name: "ECDSA" | "ECDH"
) {
  const key = yield* cryptoOperation(() =>
    crypto.subtle.generateKey(
      { name, namedCurve: "P-256" },
      true,
      name === "ECDSA" ? ["sign", "verify"] : ["deriveBits"]
    )
  );

  const pair = yield* Schema.decodeUnknownEffect(Pair)(key);

  return yield* Schema.decodeUnknownEffect(PrivateJwk)(
    yield* cryptoOperation(() =>
      crypto.subtle.exportKey("jwk", pair.privateKey)
    )
  );
});

const publicKey = (key: RuntimeIdentity["signing"]) => ({
  crv: key.crv,
  kty: key.kty,
  x: key.x,
  y: key.y,
});

export const publicDocument = (identity: RuntimeIdentity): PeerDocument => ({
  authentication: [`${identity.did}#atproto`],
  id: identity.did,
  keyAgreement: [`${identity.did}#encryption`],
  verificationMethod: [
    {
      controller: identity.did,
      id: `${identity.did}#atproto`,
      publicKeyJwk: publicKey(identity.signing),
    },
    {
      controller: identity.did,
      id: `${identity.did}#encryption`,
      publicKeyJwk: publicKey(identity.agreement),
    },
  ],
});

const fail = (reason: string) => new IdentityError({ reason });

export const signerSelection = Effect.fn("RatKing.signerSelection")(
  function* signerSelection(name: string) {
    const settings = yield* Settings;
    const canonical = canonicalName(settings.reserved, name);

    const fd = yield* signerFd.pipe(
      Effect.mapError(() =>
        fail("Invalid desk signer descriptor configuration")
      )
    );

    return {
      fd,
      required:
        Option.isSome(fd) || settings.signerNames?.includes(canonical) === true,
    };
  }
);

export const claimName = Effect.fn("RatKing.claimName")(function* claimName(
  facts: SessionFacts
) {
  const settings = yield* Settings;
  const directory = yield* Directory;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(settings.state, "claims.json");

  return yield* withLock(
    path.join(settings.state, "locks"),
    "names",
    Effect.gen(function* claim() {
      const claims = yield* fs.readFileString(file).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Claims))
        ),
        Effect.orElseSucceed((): typeof Claims.Type => ({}))
      );

      const known = new Set((yield* directory.list).map((entry) => entry.name));

      const taken = (name: string) => {
        const holder = claims[name];

        return holder === undefined
          ? known.has(name)
          : holder.session !== facts.session && facts.alive(holder.pid);
      };

      if (facts.derived === true && Option.isSome(facts.env)) {
        const name = facts.env.value;
        const holder = claims[name];

        const rival =
          holder !== undefined &&
          holder.session !== facts.session &&
          facts.alive(holder.pid);

        if (
          rival ||
          isReserved(settings.reserved, name) ||
          (known.has(name) && holder?.session !== facts.session)
        ) {
          return yield* Effect.fail(
            fail(
              rival
                ? `${name} is held by session ${holder.session}; use /ratking connect with a different name`
                : `${name} is reserved or already in the directory; use /ratking connect with a different name`
            )
          );
        }
      }

      const own: OwnName = yield* Result.match(
        deriveName({
          env:
            facts.fork === undefined
              ? facts.env
              : Option.some(forkName(facts.fork, facts.session, taken)),
          pane: facts.pane,
          reserved: settings.reserved,
          session: facts.session,
          taken,
        }),
        {
          onFailure: (error) => Effect.fail(fail(error.reason)),
          onSuccess: Effect.succeed,
        }
      );

      if (own.source !== "env" || facts.derived === true) {
        yield* writePrivateJson(
          file,
          yield* Schema.encodeEffect(Schema.fromJsonString(Claims))({
            ...claims,
            [own.name]: { pid: facts.pid, session: facts.session },
          })
        );
      }

      return own;
    })
  ).pipe(
    Effect.mapError((error) =>
      Schema.is(IdentityError)(error) ? error : fail("Name claim failed")
    )
  );
});

const resolveLocalIdentity = Effect.fn("RatKing.ensureIdentity")(
  function* resolveLocalIdentity(
    name: string,
    parent: typeof ForkParent.Type | undefined,
    mode: "provision" | "successor" | "attach"
  ) {
    const settings = yield* Settings;
    const selection = yield* signerSelection(name);

    if (selection.required) {
      if (Option.isNone(selection.fd)) {
        return yield* fail(
          "Protected Rat King name requires an inherited desk signer grant"
        );
      }

      const canonical = canonicalName(settings.reserved, name);

      const entries = yield* readDirectoryEntries(settings.directory).pipe(
        Effect.mapError(() => fail("Desk signer directory unavailable"))
      );

      const did =
        settings.reserved[canonical]?.did ??
        entries[canonical]?.did ??
        didFor(settings.didTemplate, settings.reserved, canonical);

      const identity = yield* bindDeskSigner(
        selection.fd.value,
        canonical,
        did
      ).pipe(Effect.mapError((error) => fail(error.reason)));

      return { identity, secret: "inherited desk signer grant" };
    }

    const store = yield* SecretStore;
    const issuer = yield* Issuer;
    const path = yield* Path.Path;

    const reserved = isReserved(settings.reserved, name);

    return yield* withLock(
      path.join(settings.state, "locks"),
      "provision",
      Effect.gen(function* provision() {
        const entries = yield* readDirectoryEntries(settings.directory);

        const canonical = canonicalName(settings.reserved, name);

        const boundDid =
          settings.reserved[canonical]?.did ?? entries[canonical]?.did;

        const { held, secret } = yield* locateIdentitySecret(name);

        if (held) {
          const identity = yield* Schema.decodeEffect(
            Schema.fromJsonString(Identity)
          )(Redacted.value(yield* store.lease(secret))).pipe(
            Effect.mapError(() => fail("Identity secret is malformed"))
          );

          if (
            secret === scriptSecretName(name) &&
            identity.did !==
              didFor(settings.didTemplate, settings.reserved, name)
          ) {
            return yield* fail(
              `Script identity does not belong to ${name}; keys not used`
            );
          }

          const registered = boundDid === identity.did;

          if (boundDid !== undefined && !registered) {
            return yield* fail(
              `Name ${name} is bound to another identity; keys not used`
            );
          }

          if (!reserved && !registered) {
            yield* issuer.ensure(name, publicDocument(identity), parent);
          }

          return { identity, secret };
        }

        if (mode === "attach") {
          return yield* fail(
            `This machine holds no key for ${name} (secret ${secret})`
          );
        }

        const known = boundDid !== undefined;

        if (mode === "successor" && known) {
          return yield* fail(
            "Successor identity is unavailable; no key was minted"
          );
        }

        if (reserved) {
          return yield* fail(
            `Reserved name ${name} has no identity secret on this host; reserved names are never minted`
          );
        }

        if (boundDid !== undefined) {
          return { boundDid };
        }

        const identity = yield* Schema.decodeEffect(Identity)({
          agreement: yield* generateKey("ECDH"),
          did: didFor(settings.didTemplate, settings.reserved, name),
          signing: yield* generateKey("ECDSA"),
        }).pipe(Effect.mapError(() => fail("Generated identity is invalid")));

        yield* store.add(secret, Redacted.make(JSON.stringify(identity)));
        yield* issuer.ensure(name, publicDocument(identity), parent);

        return { identity, secret };
      })
    ).pipe(
      Effect.flatMap((result) => {
        if (result.boundDid === undefined) {
          return Effect.succeed(result);
        }

        return issuer
          .retiredAt(name, result.boundDid)
          .pipe(
            Effect.flatMap((date) =>
              fail(
                Option.isSome(date)
                  ? `The directory records ${name} as retired on ${date.value}; choose another name`
                  : `Name ${name} already has an identity elsewhere; not minting`
              )
            )
          );
      }),
      Effect.mapError((error) =>
        Schema.is(IdentityError)(error) ? error : fail(reasonOf(error))
      )
    );
  }
);

export const ensureIdentity = (
  name: string,
  parent?: typeof ForkParent.Type,
  requireExisting?: boolean
) =>
  resolveLocalIdentity(
    name,
    parent,
    requireExisting === true ? "successor" : "provision"
  ).pipe(Effect.map(({ identity }) => identity));

export const attachIdentity = (name: string) =>
  resolveLocalIdentity(name, undefined, "attach");
