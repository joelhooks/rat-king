import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.ratking.ticket">;
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    readonly exp: Schema.Int;
    readonly fingerprint: Schema.String;
    readonly iat: Schema.Int;
    readonly issuer: Schema.String;
    readonly name: Schema.String;
    readonly namespace: Schema.String;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.ratking.ticket";
    readonly key: "tid";
};
