import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.agentgraph.friction">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly graph: Schema.String;
    readonly id: Schema.optionalKey<Schema.String>;
    readonly kind: Schema.compose<Schema.Literals<readonly ["manual", "retry", "refusal", "surprise", "cleanup"]>, Schema.String>;
    readonly minutes: Schema.optionalKey<Schema.Int>;
    readonly project: Schema.String;
    readonly ref: Schema.optionalKey<Schema.String>;
    readonly slice: Schema.String;
    readonly version: Schema.compose<Schema.Literals<readonly ["0.1"]>, Schema.String>;
    readonly what: Schema.String;
}>>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.agentgraph.friction";
    readonly key: "tid";
};
