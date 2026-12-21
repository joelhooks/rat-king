import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.agent.profile">;
    readonly birthContext: Runtime.LexObject<Schema.Struct<{
        readonly createdAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly operator: Schema.String;
        readonly project: Schema.String;
    }>>;
    readonly callSign: Schema.optionalKey<Schema.String>;
    readonly emoji: Schema.optionalKey<Schema.String>;
    readonly genesisCid: Schema.brand<Schema.String, "Lexicon:cid">;
    readonly icon: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"blob">;
        readonly mimeType: Schema.String;
        readonly ref: Schema.decodeTo<Schema.declare<import("@atproto/lex-data").Cid<0 | 1, number, number>, import("@atproto/lex-data").Cid<0 | 1, number, number>>, Schema.declareConstructor<{
            readonly $link: string;
        }, {
            readonly $link: string;
        }, readonly [Schema.Struct<{
            readonly $link: Schema.String;
        }>], {
            readonly $link: string;
        }>, never, never>;
        readonly size: Schema.Int;
    }>>>;
    readonly themeRef: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
    readonly updatedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.ratking.agent.profile";
    readonly key: "tid";
};
