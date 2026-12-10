import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Thing: Schema.StructWithRest<Schema.Struct<{
    readonly host: Schema.optionalKey<Schema.String>;
    readonly kind: Schema.compose<Schema.Literals<readonly ["tool", "credential", "host", "service", "model", "other"]>, Schema.String>;
    readonly name: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type ThingValue = typeof Thing.Type;
export declare const Main: Schema.StructWithRest<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.agentgraph.envReport">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly error: Schema.String;
    readonly fingerprint: Schema.optionalKey<Schema.String>;
    readonly id: Schema.optionalKey<Schema.String>;
    readonly lane: Schema.optionalKey<Schema.String>;
    readonly ownerHint: Schema.optionalKey<Schema.String>;
    readonly project: Schema.optionalKey<Schema.String>;
    readonly reporter: Schema.String;
    readonly run: Schema.optionalKey<Schema.String>;
    readonly thing: Schema.StructWithRest<Schema.Struct<{
        readonly host: Schema.optionalKey<Schema.String>;
        readonly kind: Schema.compose<Schema.Literals<readonly ["tool", "credential", "host", "service", "model", "other"]>, Schema.String>;
        readonly name: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
    readonly version: Schema.compose<Schema.Literals<readonly ["0.1"]>, Schema.String>;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.agentgraph.envReport";
    readonly key: "tid";
};
