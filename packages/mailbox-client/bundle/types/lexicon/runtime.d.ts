import type { Cid as CidValue } from "@atproto/lex-data";
import type { LexString } from "@atproto/lexicon";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
export type LexValue = null | boolean | number | string | Uint8Array | CidValue | readonly LexValue[] | LexMap;
export interface LexMap {
    readonly [key: string]: LexValue;
}
export type LexJson = null | boolean | number | string | readonly LexJson[] | LexJsonMap;
export interface LexJsonMap {
    readonly [key: string]: LexJson;
}
export declare const Cid: Schema.declare<CidValue<0 | 1, number, number>, CidValue<0 | 1, number, number>>;
export declare const Link: Schema.decodeTo<Schema.declare<CidValue<0 | 1, number, number>, CidValue<0 | 1, number, number>>, Schema.declareConstructor<{
    readonly $link: string;
}, {
    readonly $link: string;
}, readonly [Schema.Struct<{
    readonly $link: Schema.String;
}>], {
    readonly $link: string;
}>, never, never>;
export declare const Bytes: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
export declare const Data: Schema.Codec<LexValue, LexJson>;
export declare const DataMap: Schema.$Record<Schema.String, Schema.Codec<LexValue, LexJson, never, never>>;
export interface LexObject<S extends Schema.Struct<Schema.Struct.Fields>> extends Schema.Bottom<S["Type"] & LexMap, S["Encoded"] & LexJsonMap, never, never, SchemaAST.Declaration, LexObject<S>> {
    readonly schema: S;
}
export declare const lexObject: <S extends Schema.Struct<Schema.Struct.Fields> & Schema.ConstraintCodec<LexMap, LexJsonMap>>(schema: S, strict?: boolean) => LexObject<S>;
export declare const TaggedMap: LexObject<Schema.Struct<{
    readonly $type: Schema.String;
}>>;
export declare const lexString: (definition: LexString) => Schema.String;
export declare const Blob: LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"blob">;
    readonly mimeType: Schema.String;
    readonly ref: Schema.decodeTo<Schema.declare<CidValue<0 | 1, number, number>, CidValue<0 | 1, number, number>>, Schema.declareConstructor<{
        readonly $link: string;
    }, {
        readonly $link: string;
    }, readonly [Schema.Struct<{
        readonly $link: Schema.String;
    }>], {
        readonly $link: string;
    }>, never, never>;
    readonly size: Schema.Int;
}>>;
export declare const XrpcErrorBody: LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
