/* oxlint-disable typescript/promise-function-async -- Effect adapters require lazy Promise thunks, not callback-style control flow. */
// @effect-diagnostics nodeBuiltinImport:off -- Node SQLite is the test adapter for the Durable Object SQL port.
import { DatabaseSync } from "node:sqlite";

import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import { Clock, Effect, Layer, Schema } from "effect";

import {
  recipientDid,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { Documents } from "../src/auth.ts";
import { IssuerStore } from "../src/issuer-store.ts";
import { NamedCell } from "../src/issuer.ts";
import { markRetired, repointRetirement } from "../src/retirement.ts";
import { SenderFence } from "../src/sender-fence.ts";
import { sqliteStore } from "../src/sqlite.ts";
import type { Sql } from "../src/sqlite.ts";
import type { MailboxStore } from "../src/store.ts";
import { leftUnread } from "../src/waiting.ts";

export const documents = Effect.fn("Test.documents")(function* documents(
  sender: CryptoKey,
  recipient: CryptoKey
) {
  const signingJwk = yield* cryptoOperation(() =>
    crypto.subtle.exportKey("jwk", sender)
  );

  const recipientJwk = yield* cryptoOperation(() =>
    crypto.subtle.exportKey("jwk", recipient)
  );

  return yield* Schema.decodeUnknownEffect(Documents)([
    {
      authentication: [`${senderDid}#atproto`],
      id: senderDid,
      keyAgreement: [],
      verificationMethod: [
        {
          controller: senderDid,
          id: `${senderDid}#atproto`,
          publicKeyJwk: signingJwk,
        },
      ],
    },
    {
      authentication: [`${recipientDid}#atproto`],
      id: recipientDid,
      keyAgreement: [`${recipientDid}#encryption`],
      verificationMethod: [
        {
          controller: recipientDid,
          id: `${recipientDid}#atproto`,
          publicKeyJwk: signingJwk,
        },
        {
          controller: recipientDid,
          id: `${recipientDid}#encryption`,
          publicKeyJwk: recipientJwk,
        },
      ],
    },
  ]);
});

export const unleasedSender = Layer.succeed(SenderFence, {
  check: () => Effect.void,
});

export const testStoreFor = (did: string, file = ":memory:") =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file)),
    (database) =>
      Effect.sync(() => {
        database.close();
      })
  ).pipe(
    Effect.map((database) => {
      const sql: Sql = {
        exec: (query, ...values) => database.prepare(query).all(...values),
        transaction: (operation) => {
          database.exec("BEGIN");

          try {
            const result = operation();
            database.exec("COMMIT");

            return result;
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        },
      };

      return { layer: sqliteStore(sql, did), sql };
    })
  );

export const testStore = testStoreFor(recipientDid);

export const storeRetirements = (
  mailbox: (did: string) => Effect.Effect<typeof MailboxStore.Service>,
  issuer?: Layer.Layer<IssuerStore>
) =>
  Layer.succeed(
    NamedCell,
    NamedCell.of({
      clear: (did, name) =>
        mailbox(did).pipe(
          Effect.flatMap((store) =>
            store.transaction((tx) => {
              const cleared = tx.retirement() !== undefined;
              tx.setRetirement(undefined);

              return cleared;
            })
          ),
          Effect.tap(() =>
            issuer === undefined
              ? Effect.void
              : IssuerStore.use((store) =>
                  store.transaction((tx) => {
                    tx.unretire(name);
                  })
                ).pipe(Effect.provide(issuer))
          )
        ),
      current: (did) =>
        mailbox(did).pipe(
          Effect.flatMap((store) => store.transaction((tx) => tx.retirement()))
        ),
      leftUnread: (did) =>
        Effect.gen(function* countUnread() {
          const store = yield* mailbox(did);
          const now = yield* Clock.currentTimeMillis;

          return yield* store.readTransaction((tx) => leftUnread(tx, now));
        }),
      presence: (did) =>
        mailbox(did).pipe(
          Effect.flatMap((store) =>
            store.transaction((tx) => {
              const retirement = tx.retirement();

              return retirement === undefined
                ? { exists: tx.document() !== undefined }
                : { exists: tx.document() !== undefined, retirement };
            })
          )
        ),
      repoint: (did, successor, updatedAt) =>
        mailbox(did).pipe(
          Effect.flatMap((store) =>
            store.transaction((tx) =>
              repointRetirement(tx, successor, updatedAt)
            )
          ),
          Effect.tap((retirement) =>
            issuer === undefined
              ? Effect.void
              : IssuerStore.use((store) =>
                  store.transaction((tx) => {
                    tx.retire({ ...retirement, did });
                  })
                ).pipe(Effect.provide(issuer))
          )
        ),
      retire: (
        did,
        retirement,
        holderMayRetire,
        _expected,
        _successorCheck,
        directoryOnly
      ) =>
        mailbox(did).pipe(
          Effect.flatMap((store) =>
            store.transaction((tx) => {
              markRetired(
                tx,
                [],
                retirement,
                holderMayRetire,
                retirement.retiredAt,
                directoryOnly
              );

              return 0;
            })
          ),
          Effect.tap(() =>
            issuer === undefined
              ? Effect.void
              : IssuerStore.use((store) =>
                  store.transaction((tx) => {
                    tx.retire({ ...retirement, did });
                  })
                ).pipe(Effect.provide(issuer))
          )
        ),
    })
  );
