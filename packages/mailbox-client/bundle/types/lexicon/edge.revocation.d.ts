import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.ratking.revocation">;
    readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly invite: Schema.String;
    readonly issuer: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.ratking.revocation";
    readonly key: "tid";
};
