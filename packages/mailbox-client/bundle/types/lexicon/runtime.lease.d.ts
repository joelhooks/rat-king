import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Claude: Runtime.LexObject<Schema.Struct<{
    readonly executionId: Schema.optionalKey<Schema.String>;
    readonly paneId: Schema.optionalKey<Schema.String>;
    readonly sessionId: Schema.optionalKey<Schema.String>;
}>>;
export type ClaudeValue = typeof Claude.Type;
export declare const Codex: Runtime.LexObject<Schema.Struct<{
    readonly executionId: Schema.optionalKey<Schema.String>;
    readonly paneId: Schema.optionalKey<Schema.String>;
    readonly sessionId: Schema.optionalKey<Schema.String>;
}>>;
export type CodexValue = typeof Codex.Type;
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly generation: Schema.Int;
    readonly harness: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#pi">;
        readonly executionId: Schema.optionalKey<Schema.String>;
        readonly paneId: Schema.optionalKey<Schema.String>;
        readonly sessionId: Schema.optionalKey<Schema.String>;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#claude">;
        readonly executionId: Schema.optionalKey<Schema.String>;
        readonly paneId: Schema.optionalKey<Schema.String>;
        readonly sessionId: Schema.optionalKey<Schema.String>;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#codex">;
        readonly executionId: Schema.optionalKey<Schema.String>;
        readonly paneId: Schema.optionalKey<Schema.String>;
        readonly sessionId: Schema.optionalKey<Schema.String>;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#opencode">;
        readonly executionId: Schema.optionalKey<Schema.String>;
        readonly paneId: Schema.optionalKey<Schema.String>;
        readonly sessionId: Schema.optionalKey<Schema.String>;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#other">;
        readonly executionId: Schema.optionalKey<Schema.String>;
        readonly kind: Schema.String;
        readonly paneId: Schema.optionalKey<Schema.String>;
        readonly sessionId: Schema.optionalKey<Schema.String>;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.String;
    }>>]>;
    readonly issuedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly renders: Schema.optionalKey<Schema.$Array<Schema.String>>;
}>>;
export type MainValue = typeof Main.Type;
export declare const Opencode: Runtime.LexObject<Schema.Struct<{
    readonly executionId: Schema.optionalKey<Schema.String>;
    readonly paneId: Schema.optionalKey<Schema.String>;
    readonly sessionId: Schema.optionalKey<Schema.String>;
}>>;
export type OpencodeValue = typeof Opencode.Type;
export declare const Other: Runtime.LexObject<Schema.Struct<{
    readonly executionId: Schema.optionalKey<Schema.String>;
    readonly kind: Schema.String;
    readonly paneId: Schema.optionalKey<Schema.String>;
    readonly sessionId: Schema.optionalKey<Schema.String>;
}>>;
export type OtherValue = typeof Other.Type;
export declare const Pi: Runtime.LexObject<Schema.Struct<{
    readonly executionId: Schema.optionalKey<Schema.String>;
    readonly paneId: Schema.optionalKey<Schema.String>;
    readonly sessionId: Schema.optionalKey<Schema.String>;
}>>;
export type PiValue = typeof Pi.Type;
