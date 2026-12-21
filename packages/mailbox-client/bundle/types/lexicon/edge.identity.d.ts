import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const PublicKey: Runtime.LexObject<Schema.Struct<{
    readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
    readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
    readonly x: Schema.String;
    readonly y: Schema.String;
}>>;
export type PublicKeyValue = typeof PublicKey.Type;
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.ratking.identity">;
    readonly atprotoHandle: Schema.brand<Schema.String, "Lexicon:handle">;
    readonly audience: Schema.compose<Schema.Literal<"https://ratking.sh/mcp">, Schema.String>;
    readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly handle: Schema.String;
    readonly publicKey: Runtime.LexObject<Schema.Struct<{
        readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
        readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
        readonly x: Schema.String;
        readonly y: Schema.String;
    }>>;
    readonly subject: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.ratking.identity";
    readonly key: "tid";
};
