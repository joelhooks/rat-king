import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.attention.receipt">;
    readonly operation: Schema.compose<Schema.Literals<readonly ["putPreferences", "putStatus"]>, Schema.String>;
    readonly previousSeq: Schema.optionalKey<Schema.Int>;
    readonly seq: Schema.Int;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.ratking.attention.receipt";
    readonly key: "any";
};
