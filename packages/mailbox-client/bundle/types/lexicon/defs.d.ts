import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Aad: Runtime.LexObject<Schema.Struct<{
    readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type AadValue = typeof Aad.Type;
export declare const AppSignature: Runtime.LexObject<Schema.Struct<{
    readonly algorithm: Schema.String;
    readonly keyId: Schema.brand<Schema.String, "Lexicon:uri">;
    readonly publicKeyMultibase: Schema.optionalKey<Schema.String>;
    readonly signature: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
}>>;
export type AppSignatureValue = typeof AppSignature.Type;
export declare const BirthContext: Runtime.LexObject<Schema.Struct<{
    readonly createdAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly operator: Schema.String;
    readonly project: Schema.String;
}>>;
export type BirthContextValue = typeof BirthContext.Type;
export declare const DelegationReceipt: Runtime.LexObject<Schema.Struct<{
    readonly to: Schema.String;
    readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
}>>;
export type DelegationReceiptValue = typeof DelegationReceipt.Type;
export declare const DeliveryState: Schema.String;
export type DeliveryStateValue = typeof DeliveryState.Type;
export declare const DeliveryStateKnownValues: readonly ["accepted", "queued", "delivered", "acked", "expired", "failed"];
export type DeliveryStateKnown = (typeof DeliveryStateKnownValues)[number];
export declare const isDeliveryStateKnown: (value: DeliveryStateValue) => value is DeliveryStateKnown;
export declare const PublicJwk: Runtime.LexObject<Schema.Struct<{
    readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
    readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
    readonly x: Schema.String;
    readonly y: Schema.String;
}>>;
export type PublicJwkValue = typeof PublicJwk.Type;
export declare const DidVerificationMethod: Runtime.LexObject<Schema.Struct<{
    readonly controller: Schema.String;
    readonly id: Schema.String;
    readonly publicKeyJwk: Runtime.LexObject<Schema.Struct<{
        readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
        readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
        readonly x: Schema.String;
        readonly y: Schema.String;
    }>>;
}>>;
export type DidVerificationMethodValue = typeof DidVerificationMethod.Type;
export declare const DidDocument: Runtime.LexObject<Schema.Struct<{
    readonly authentication: Schema.$Array<Schema.String>;
    readonly id: Schema.brand<Schema.String, "Lexicon:did">;
    readonly keyAgreement: Schema.$Array<Schema.String>;
    readonly verificationMethod: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly controller: Schema.String;
        readonly id: Schema.String;
        readonly publicKeyJwk: Runtime.LexObject<Schema.Struct<{
            readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
            readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
            readonly x: Schema.String;
            readonly y: Schema.String;
        }>>;
    }>>>;
}>>;
export type DidDocumentValue = typeof DidDocument.Type;
export declare const HpkeSuite: Runtime.LexObject<Schema.Struct<{
    readonly aeadId: Schema.Int;
    readonly kdfId: Schema.Int;
    readonly kemId: Schema.Int;
}>>;
export type HpkeSuiteValue = typeof HpkeSuite.Type;
export declare const EncryptedEnvelope: Runtime.LexObject<Schema.Struct<{
    readonly aad: Runtime.LexObject<Schema.Struct<{
        readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
    readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
    readonly suite: Runtime.LexObject<Schema.Struct<{
        readonly aeadId: Schema.Int;
        readonly kdfId: Schema.Int;
        readonly kemId: Schema.Int;
    }>>;
    readonly version: Schema.Int;
}>>;
export type EncryptedEnvelopeValue = typeof EncryptedEnvelope.Type;
export declare const MessageRef: Runtime.LexObject<Schema.Struct<{
    readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
}>>;
export type MessageRefValue = typeof MessageRef.Type;
export declare const SignedPass: Runtime.LexObject<Schema.Struct<{
    readonly record: Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.ratking.pass">;
        readonly desk: Schema.String;
        readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly exp: Schema.Int;
        readonly iat: Schema.Int;
        readonly nonce: Schema.String;
        readonly run: Schema.String;
        readonly scope: Schema.$Array<Schema.String>;
        readonly v: Schema.Literal<1>;
        readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly signature: Schema.String;
}>>;
export type SignedPassValue = typeof SignedPass.Type;
export declare const PassRun: Schema.String;
export type PassRunValue = typeof PassRun.Type;
export declare const Via: Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.String;
    readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly pass: Runtime.LexObject<Schema.Struct<{
        readonly record: Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.ratking.pass">;
            readonly desk: Schema.String;
            readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly exp: Schema.Int;
            readonly iat: Schema.Int;
            readonly nonce: Schema.String;
            readonly run: Schema.String;
            readonly scope: Schema.$Array<Schema.String>;
            readonly v: Schema.Literal<1>;
            readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
        }>>;
        readonly signature: Schema.String;
    }>>;
    readonly run: Schema.String;
    readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ViaValue = typeof Via.Type;
export declare const Receipt: Runtime.LexObject<Schema.Struct<{
    readonly delegated: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly to: Schema.String;
        readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>>;
    readonly delegatedFor: Schema.optionalKey<Schema.String>;
    readonly delegatedTo: Schema.optionalKey<Schema.String>;
    readonly detail: Schema.optionalKey<Schema.String>;
    readonly message: Runtime.LexObject<Schema.Struct<{
        readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
    }>>;
    readonly originalId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly recordedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly resolvedFrom: Schema.optionalKey<Schema.String>;
    readonly seq: Schema.Int;
    readonly state: Schema.String;
    readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly desk: Schema.String;
        readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly pass: Runtime.LexObject<Schema.Struct<{
            readonly record: Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.ratking.pass">;
                readonly desk: Schema.String;
                readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly exp: Schema.Int;
                readonly iat: Schema.Int;
                readonly nonce: Schema.String;
                readonly run: Schema.String;
                readonly scope: Schema.$Array<Schema.String>;
                readonly v: Schema.Literal<1>;
                readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
            }>>;
            readonly signature: Schema.String;
        }>>;
        readonly run: Schema.String;
        readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
    }>>>;
    readonly wakeReason: Schema.optionalKey<Schema.String>;
    readonly woke: Schema.optionalKey<Schema.Boolean>;
}>>;
export type ReceiptValue = typeof Receipt.Type;
export declare const MessageEvent: Runtime.LexObject<Schema.Struct<{
    readonly admittedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly envelope: Runtime.LexObject<Schema.Struct<{
        readonly aad: Runtime.LexObject<Schema.Struct<{
            readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        }>>;
        readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
            readonly $bytes: Schema.Uint8ArrayFromBase64;
        }>, Schema.declareConstructor<{
            readonly $bytes: string;
        }, {
            readonly $bytes: string;
        }, readonly [Schema.Struct<{
            readonly $bytes: Schema.String;
        }>], {
            readonly $bytes: string;
        }>>, never, never>;
        readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
            readonly $bytes: Schema.Uint8ArrayFromBase64;
        }>, Schema.declareConstructor<{
            readonly $bytes: string;
        }, {
            readonly $bytes: string;
        }, readonly [Schema.Struct<{
            readonly $bytes: Schema.String;
        }>], {
            readonly $bytes: string;
        }>>, never, never>;
        readonly suite: Runtime.LexObject<Schema.Struct<{
            readonly aeadId: Schema.Int;
            readonly kdfId: Schema.Int;
            readonly kemId: Schema.Int;
        }>>;
        readonly version: Schema.Int;
    }>>;
    readonly previousSeq: Schema.optionalKey<Schema.Int>;
    readonly receipt: Runtime.LexObject<Schema.Struct<{
        readonly delegated: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly to: Schema.String;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>;
        readonly delegatedFor: Schema.optionalKey<Schema.String>;
        readonly delegatedTo: Schema.optionalKey<Schema.String>;
        readonly detail: Schema.optionalKey<Schema.String>;
        readonly message: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
        }>>;
        readonly originalId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recordedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly resolvedFrom: Schema.optionalKey<Schema.String>;
        readonly seq: Schema.Int;
        readonly state: Schema.String;
        readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly desk: Schema.String;
            readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly pass: Runtime.LexObject<Schema.Struct<{
                readonly record: Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.Literal<"sh.ratking.pass">;
                    readonly desk: Schema.String;
                    readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                    readonly exp: Schema.Int;
                    readonly iat: Schema.Int;
                    readonly nonce: Schema.String;
                    readonly run: Schema.String;
                    readonly scope: Schema.$Array<Schema.String>;
                    readonly v: Schema.Literal<1>;
                    readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
                }>>;
                readonly signature: Schema.String;
            }>>;
            readonly run: Schema.String;
            readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
        }>>>;
        readonly wakeReason: Schema.optionalKey<Schema.String>;
        readonly woke: Schema.optionalKey<Schema.Boolean>;
    }>>;
    readonly seq: Schema.Int;
}>>;
export type MessageEventValue = typeof MessageEvent.Type;
export declare const PassIntent: Runtime.LexObject<Schema.Struct<{
    readonly wakeReason: Schema.compose<Schema.Literals<readonly ["to", "quiet"]>, Schema.String>;
    readonly woke: Schema.Boolean;
}>>;
export type PassIntentValue = typeof PassIntent.Type;
export declare const PassRequest: Runtime.LexObject<Schema.Struct<{
    readonly aud: Schema.String;
    readonly envelopeDigest: Schema.String;
    readonly exp: Schema.Int;
    readonly iat: Schema.Int;
    readonly intent: Runtime.LexObject<Schema.Struct<{
        readonly wakeReason: Schema.compose<Schema.Literals<readonly ["to", "quiet"]>, Schema.String>;
        readonly woke: Schema.Boolean;
    }>>;
    readonly jti: Schema.String;
    readonly lxm: Schema.brand<Schema.String, "Lexicon:nsid">;
    readonly passDigest: Schema.String;
}>>;
export type PassRequestValue = typeof PassRequest.Type;
export declare const ReceiptEvent: Runtime.LexObject<Schema.Struct<{
    readonly previousSeq: Schema.optionalKey<Schema.Int>;
    readonly receipt: Runtime.LexObject<Schema.Struct<{
        readonly delegated: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly to: Schema.String;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>;
        readonly delegatedFor: Schema.optionalKey<Schema.String>;
        readonly delegatedTo: Schema.optionalKey<Schema.String>;
        readonly detail: Schema.optionalKey<Schema.String>;
        readonly message: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
        }>>;
        readonly originalId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recordedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly resolvedFrom: Schema.optionalKey<Schema.String>;
        readonly seq: Schema.Int;
        readonly state: Schema.String;
        readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly desk: Schema.String;
            readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly pass: Runtime.LexObject<Schema.Struct<{
                readonly record: Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.Literal<"sh.ratking.pass">;
                    readonly desk: Schema.String;
                    readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                    readonly exp: Schema.Int;
                    readonly iat: Schema.Int;
                    readonly nonce: Schema.String;
                    readonly run: Schema.String;
                    readonly scope: Schema.$Array<Schema.String>;
                    readonly v: Schema.Literal<1>;
                    readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
                }>>;
                readonly signature: Schema.String;
            }>>;
            readonly run: Schema.String;
            readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
        }>>>;
        readonly wakeReason: Schema.optionalKey<Schema.String>;
        readonly woke: Schema.optionalKey<Schema.Boolean>;
    }>>;
    readonly seq: Schema.Int;
}>>;
export type ReceiptEventValue = typeof ReceiptEvent.Type;
export declare const SignedMessage: Runtime.LexObject<Schema.Struct<{
    readonly appSignature: Runtime.LexObject<Schema.Struct<{
        readonly algorithm: Schema.String;
        readonly keyId: Schema.brand<Schema.String, "Lexicon:uri">;
        readonly publicKeyMultibase: Schema.optionalKey<Schema.String>;
        readonly signature: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
            readonly $bytes: Schema.Uint8ArrayFromBase64;
        }>, Schema.declareConstructor<{
            readonly $bytes: string;
        }, {
            readonly $bytes: string;
        }, readonly [Schema.Struct<{
            readonly $bytes: Schema.String;
        }>], {
            readonly $bytes: string;
        }>>, never, never>;
    }>>;
    readonly canonicalSigningBytes: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
}>>;
export type SignedMessageValue = typeof SignedMessage.Type;
export declare const SigningPayload: Runtime.LexObject<Schema.Struct<{
    readonly aad: Runtime.LexObject<Schema.Struct<{
        readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly body: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
    readonly createdAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly replyTo: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
    }>>>;
    readonly suite: Runtime.LexObject<Schema.Struct<{
        readonly aeadId: Schema.Int;
        readonly kdfId: Schema.Int;
        readonly kemId: Schema.Int;
    }>>;
    readonly urgent: Schema.optionalKey<Schema.Literal<true>>;
    readonly version: Schema.Int;
}>>;
export type SigningPayloadValue = typeof SigningPayload.Type;
