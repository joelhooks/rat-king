import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { base58btc } from "multiformats/bases/base58";
import { expect } from "vitest";

import type { AccountState } from "../src/identity/account.ts";
import { Key } from "../src/identity/keys.ts";
import {
  AccountDid,
  didForHost,
  Handle,
  handleForHost,
  identityZone,
  reservedIdentityHost,
} from "../src/identity/names.ts";
import { documentFor, handleTxtPlan } from "../src/identity/views.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const id = integer(1, 10_000);

const zone = "fixture.invalid";

it.prop(
  "project-row identity hosts map to a DID, not a handle",
  [id, id],
  ([project, row]) => {
    const hostname = `project-${project}--row-${row}.${zone}`;
    expect(didForHost(hostname, zone)).toEqual(
      Option.some(`did:web:${hostname}`)
    );
    expect(handleForHost(hostname, zone)).toEqual(Option.none());
  }
);

it.prop(
  "dotted account handles resolve only as handles and never as DID hosts",
  [id, id],
  ([project, row]) => {
    const hostname = `row-${row}.project-${project}.${zone}`;
    expect(handleForHost(hostname, zone)).toEqual(Option.some(hostname));
    expect(didForHost(hostname, zone)).toEqual(Option.none());
  }
);

it.prop(
  "an account host at exactly 63 label bytes fits but one more does not",
  [integer(1, 60)],
  ([left]) => {
    const prefix = `${"a".repeat(left)}--${"b".repeat(61 - left)}`;
    expect(Option.isSome(didForHost(`${prefix}.${zone}`, zone))).toBe(true);
    expect(didForHost(`${prefix}b.${zone}`, zone)).toEqual(Option.none());
  }
);

it.prop(
  "an extra dot level cannot be interpreted as part of an account handle",
  [id, id, id],
  ([r, p, extra]) => {
    expect(
      handleForHost(`row-${r}.project-${p}.extra-${extra}.${zone}`, zone)
    ).toEqual(Option.none());
  }
);

it.prop(
  "a host ending in the same characters but not the same DNS zone never resolves",
  [id],
  ([n]) => {
    expect(didForHost(`row-${n}--project-${n}.not${zone}`, zone)).toEqual(
      Option.none()
    );
    expect(handleForHost(`row-${n}.project-${n}.not${zone}`, zone)).toEqual(
      Option.none()
    );
  }
);

it.prop(
  "the PDS subtree is reserved only in the identity zone",
  [id],
  ([n]) => {
    const hostname = `fixture-${n}.pds.${identityZone}`;
    expect(reservedIdentityHost(hostname, identityZone)).toBe(true);
    expect(reservedIdentityHost(hostname, zone)).toBe(false);
    expect(handleForHost(hostname, identityZone)).toEqual(Option.none());
  }
);

it.prop(
  "a lookalike PDS project remains available and is not reserved by substring",
  [id],
  ([n]) => {
    const hostname = `fixture-${n}.notpds.${identityZone}`;
    expect(reservedIdentityHost(hostname, identityZone)).toBe(false);
    expect(handleForHost(hostname, identityZone)).toEqual(
      Option.some(hostname)
    );
  }
);

it.prop(
  "DID web paths and ports never become account DID hosts",
  [id, Schema.Literals(["/path", "%3A443", "#atproto"])],
  ([n, suffix]) => {
    expect(Schema.is(AccountDid)(`did:web:fixture-${n}.invalid${suffix}`)).toBe(
      false
    );
  }
);

const multikey = (prefix: readonly number[], length: number, byte: number) => {
  const bytes = new Uint8Array(length).fill(byte);
  bytes.set(prefix);

  return base58btc.encode(bytes);
};

it.prop(
  "X25519 public keys belong only in the encryption role",
  [integer(0, 255), Schema.Literals(["atproto", "mailbox-auth", "kem"])],
  ([byte, otherPurpose]) => {
    const publicKeyMultibase = multikey([0xec, 0x01], 34, byte);
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: "encryption" })).toBe(
      true
    );
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: otherPurpose })).toBe(
      false
    );
  }
);

it.prop(
  "compressed secp256k1 is not permitted as an agreement key",
  [integer(0, 255), Schema.Literals([2, 3])],
  ([byte, point]) => {
    const publicKeyMultibase = multikey([0xe7, 0x01, point], 35, byte);
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: "atproto" })).toBe(
      true
    );
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: "encryption" })).toBe(
      false
    );
  }
);

it.prop(
  "P-256 compressed keys cannot carry extra or missing bytes",
  [integer(0, 255), Schema.Literals([34, 36])],
  ([byte, size]) => {
    const publicKeyMultibase = multikey([0x80, 0x24, 2], size, byte);
    expect(
      Schema.is(Key)({ publicKeyMultibase, purpose: "mailbox-auth" })
    ).toBe(false);
  }
);

it.prop(
  "KEM multikey bytes require the KEM role rather than a signing or agreement role",
  [integer(0, 255), Schema.Literals(["atproto", "mailbox-auth", "encryption"])],
  ([byte, role]) => {
    const publicKeyMultibase = multikey([0x8c, 0x24], 1186, byte);
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: "kem" })).toBe(true);
    expect(Schema.is(Key)({ publicKeyMultibase, purpose: role })).toBe(false);
  }
);

const did = (n: number) =>
  Schema.decodeUnknownSync(AccountDid)(`did:web:fixture-${n}.invalid`);

const account = (patch: Partial<AccountState> = {}): AccountState => ({
  handle: null,
  keys: [],
  status: "active",
  ...patch,
});

const key = (
  purpose: AccountState["keys"][number]["purpose"],
  version: number,
  rotatedOutAt: number | null = null
) => ({
  publicKeyMultibase: `zfixture${version}`,
  purpose,
  rotatedOutAt,
  version,
});

it.prop(
  "retired signing keys remain discoverable but cannot appear under authentication",
  [id, id],
  ([n, at]) => {
    const owner = did(n);

    const value = documentFor({
      account: account({
        keys: [key("mailbox-auth", 1, at), key("mailbox-auth", 2)],
      }),
      did: owner,
    });

    expect(value?.authentication).toEqual([`${owner}#mailbox-auth-2`]);
    expect(value?.verificationMethod[0]).toMatchObject({
      id: `${owner}#mailbox-auth-1`,
      rotatedOutAt: at,
    });
  }
);

it.prop(
  "the conventional atproto alias always selects the current key and is never duplicated for history",
  [id, id],
  ([n, at]) => {
    const owner = did(n);

    const value = documentFor({
      account: account({ keys: [key("atproto", 1, at), key("atproto", 2)] }),
      did: owner,
    });

    expect(
      value?.verificationMethod.filter((item) => item.id === `${owner}#atproto`)
    ).toEqual([
      {
        controller: owner,
        id: `${owner}#atproto`,
        publicKeyMultibase: "zfixture2",
        type: "Multikey",
      },
    ]);
  }
);

it.prop(
  "active KEM and encryption keys enter agreement but never authentication",
  [id, id],
  ([n, version]) => {
    const owner = did(n);

    const value = documentFor({
      account: account({
        keys: [
          key("kem", version),
          key("encryption", version + 1),
          key("atproto", version + 2),
        ],
      }),
      did: owner,
    });

    expect(value?.authentication).toEqual([]);
    expect(value?.keyAgreement).toEqual([
      `${owner}#kem-${version}`,
      `${owner}#encryption-${version + 1}`,
    ]);
  }
);

it.prop("an unregistered DID never produces a public document", [id], ([n]) => {
  expect(
    documentFor({ account: account({ status: "unregistered" }), did: did(n) })
  ).toBeNull();
});

it.prop(
  "only named accounts emit a handle TXT plan and each TXT value names its own DID",
  [id, id],
  ([left, right]) => {
    const handle = Schema.decodeUnknownSync(Handle)(
      `fixture-${left}.fixture.invalid`
    );

    const records = handleTxtPlan([
      { account: account({ handle }), did: did(left) },
      { account: account({ status: "retired" }), did: did(right) },
    ]);

    expect(records).toEqual([
      { name: `_atproto.${handle}`, type: "TXT", value: `did=${did(left)}` },
    ]);
  }
);
