import { it } from "@effect/vitest";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import { Settings } from "@rat-king/ratking-client/config";
import { scriptSecretName, secretName } from "@rat-king/ratking-client/name";
import { SecretStore } from "@rat-king/ratking-client/secrets";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Option,
  Redacted,
  Result,
} from "effect";
import { expect } from "vitest";

import { existingDeskIdentity } from "../scripts/phone-preview-ask.ts";
import { deskDid, party, phoneDid } from "./approval-fixture.ts";

const deskName = "sample/desk";

const fleet = secretName(deskName);

const script = scriptSecretName(deskName);

it.effect(
  "preview custody uses only an existing canonical desk identity and never falls back for a protected name",
  () =>
    Effect.gen(function* previewCustody() {
      const keys = yield* party(deskDid);

      const signing = yield* cryptoOperation(
        crypto.subtle.exportKey.bind(
          crypto.subtle,
          "jwk",
          keys.signing.privateKey
        )
      );

      const agreement = yield* cryptoOperation(
        crypto.subtle.exportKey.bind(
          crypto.subtle,
          "jwk",
          keys.agreement.privateKey
        )
      );

      const scenarios = [
        {
          accepted: true,
          checked: [fleet],
          did: deskDid,
          leased: [fleet],
          name: deskName,
          present: [fleet, script],
        },
        {
          accepted: true,
          checked: [fleet, script],
          did: deskDid,
          leased: [script],
          name: deskName,
          present: [script],
        },
        {
          accepted: false,
          checked: [fleet, script],
          did: deskDid,
          leased: [],
          name: deskName,
          present: [],
        },
        {
          accepted: false,
          checked: [fleet],
          did: phoneDid,
          leased: [fleet],
          name: deskName,
          present: [fleet],
        },
        {
          accepted: false,
          checked: [],
          did: deskDid,
          leased: [],
          name: "sample/alias",
          present: [fleet],
        },
        {
          accepted: false,
          checked: [],
          did: deskDid,
          leased: [],
          name: "sample/unknown",
          present: [fleet],
        },
        {
          accepted: false,
          checked: [],
          did: deskDid,
          leased: [],
          name: deskName,
          present: [fleet],
          protectedName: true,
        },
        {
          accepted: false,
          checked: [],
          did: deskDid,
          fd: 1,
          leased: [],
          name: deskName,
          present: [fleet],
        },
      ];

      for (const scenario of scenarios) {
        const checked: string[] = [];
        const leased: string[] = [];

        const outcome = yield* existingDeskIdentity(scenario.name).pipe(
          Effect.scoped,
          Effect.provideService(Settings, {
            askTimeoutMs: 1,
            didTemplate: "did:web:{agent}.example.invalid",
            directory: "synthetic",
            documents: [],
            encrypt: true,
            endpoint: "https://mail.example.invalid",
            issuer: Option.none(),
            refuse: [],
            relays: [],
            reserved: {
              [deskName]: { aliases: ["sample/alias"], did: deskDid },
            },
            secretsCommand: "unused",
            serviceDid: "did:web:mail.example.invalid",
            signerNames: scenario.protectedName === true ? [deskName] : [],
            state: "unused",
          }),
          Effect.provideService(SecretStore, {
            add: () => Effect.die("preview must never provision a key"),
            exists: (name) =>
              Effect.sync(() => {
                checked.push(name);

                return scenario.present.includes(name);
              }),
            lease: (name) =>
              Effect.sync(() => {
                leased.push(name);

                return Redacted.make(
                  JSON.stringify({ agreement, did: scenario.did, signing })
                );
              }),
          }),
          Effect.provide([
            FileSystem.layerNoop({
              readFileString: () => Effect.succeed("{}"),
            }),
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ RATKING_SIGNER_FD: scenario.fd })
            ),
          ]),
          Effect.result
        );

        expect(checked).toEqual(scenario.checked);
        expect(leased).toEqual(scenario.leased);
        expect(outcome._tag).toBe(scenario.accepted ? "Success" : "Failure");

        if (Result.isSuccess(outcome)) {
          expect(outcome.success.did).toBe(deskDid);
        }
      }
    })
);
