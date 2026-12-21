import {
  graphemeLen,
  utf8Len,
  isCid,
  parseCid,
  parseCidSafe,
} from "@atproto/lex-data";
import type { Cid as CidValue } from "@atproto/lex-data";
import type { LexString } from "@atproto/lexicon";
import * as Syntax from "@atproto/syntax";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";
import { parse as parseLink } from "multiformats/link";

export type LexValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | CidValue
  | readonly LexValue[]
  | LexMap;

export interface LexMap {
  readonly [key: string]: LexValue;
}

export type LexJson =
  | null
  | boolean
  | number
  | string
  | readonly LexJson[]
  | LexJsonMap;

export interface LexJsonMap {
  readonly [key: string]: LexJson;
}

export const Cid = Schema.declare((value): value is CidValue =>
  isCid(value, { flavor: "dasl" })
);

const CidText = Schema.String.check(
  Schema.makeFilter(
    (value) => parseCidSafe(value, { flavor: "dasl" }) !== null,
    { expected: "CIDv1, raw or DAG-CBOR, SHA-256" }
  )
);

const rejectExtra = (
  input: typeof Schema.ObjectKeyword.Type,
  options: SchemaAST.ParseOptions,
  key?: string
) =>
  Effect.fail(
    new SchemaIssue.InvalidValue(
      {
        message:
          key === undefined
            ? "Unexpected object key"
            : `Unexpected object key: ${key}`,
      },
      input,
      options
    )
  );

const wrapper = <S extends Schema.Struct<Schema.Struct.Fields>>(schema: S) =>
  Schema.declareConstructor<S["Type"], S["Encoded"]>()([schema], ([inner]) => {
    const parse = SchemaParser.decodeUnknownEffect(inner);

    return (input, _, options) =>
      Predicate.isObject(input) && Object.keys(input).length !== 1
        ? rejectExtra(input, options)
        : parse(input, options);
  });

export const Link = wrapper(Schema.Struct({ $link: CidText })).pipe(
  Schema.decodeTo(Cid, {
    decode: SchemaGetter.transform((value) =>
      parseCid(value.$link, { flavor: "dasl" })
    ),
    encode: SchemaGetter.transform((value) => ({ $link: value.toString() })),
  })
);

export const Bytes = wrapper(Schema.Struct({ $bytes: Schema.String }))
  .pipe(Schema.decodeTo(Schema.Struct({ $bytes: Schema.Uint8ArrayFromBase64 })))
  .pipe(
    Schema.decodeTo(Schema.Uint8Array, {
      decode: SchemaGetter.transform((value) => value.$bytes),
      encode: SchemaGetter.transform((value) => ({ $bytes: value })),
    })
  );

export const Data: Schema.Codec<LexValue, LexJson> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Int,
    Schema.String,
    Bytes,
    Link,
    Schema.Array(Data),
    Schema.Record(Schema.String, Data).check(
      Schema.makeFilter(
        (value) => !("$bytes" in value) && !("$link" in value),
        { expected: "data map, not a malformed byte or link wrapper" }
      )
    ),
  ])
);

export const DataMap = Schema.Record(Schema.String, Data).check(
  Schema.makeFilter((value) => !("$bytes" in value) && !("$link" in value), {
    expected: "data-model map",
  })
);

export interface LexObject<
  S extends Schema.Struct<Schema.Struct.Fields>,
> extends Schema.Bottom<
  S["Type"] & LexMap,
  S["Encoded"] & LexJsonMap,
  never,
  never,
  SchemaAST.Declaration,
  LexObject<S>
> {
  readonly schema: S;
}

const nested = Symbol("nested Lexicon map");

const Extensions = Schema.Record(Schema.String, Data);

export const lexObject = <
  S extends Schema.Struct<Schema.Struct.Fields> &
    Schema.ConstraintCodec<LexMap, LexJsonMap>,
>(
  schema: S,
  strict = false
) => {
  const keys = new Set(Object.keys(schema.fields));

  const codec = Schema.declareConstructor<
    S["Type"] & LexMap,
    S["Encoded"] & LexJsonMap
  >()([schema, Extensions], ([fields, rest]) => {
    const parse = SchemaParser.decodeUnknownEffect(fields);
    const parseRest = SchemaParser.decodeUnknownEffect(rest);

    return (input, self, options) => {
      if (!Predicate.isObject(input)) {
        return Effect.fail(new SchemaIssue.InvalidType(self, input, options));
      }

      const extras = Object.keys(input).filter((key) => !keys.has(key));

      const fieldOptions =
        nested in options ? options : { ...options, [nested]: true };

      if (extras.length === 0) {
        return parse(input, fieldOptions);
      }

      if (
        strict ||
        (nested in options &&
          (extras.includes("$bytes") || extras.includes("$link")))
      ) {
        return rejectExtra(
          input,
          options,
          strict
            ? extras[0]
            : extras.find((key) => key === "$bytes" || key === "$link")
        );
      }

      const declared =
        options.onExcessProperty === "error"
          ? Object.fromEntries(
              Object.keys(input)
                .filter((key) => keys.has(key))
                .map((key) => [key, input[key]])
            )
          : input;

      return Effect.flatMapEager(parse(declared, fieldOptions), (value) =>
        Effect.mapEager(
          parseRest(
            Object.fromEntries(extras.map((key) => [key, input[key]])),
            options
          ),
          (extensions) => ({ ...value, ...extensions })
        )
      );
    };
  });

  return Schema.make<LexObject<S>>(codec.ast, { schema });
};

export const TaggedMap = lexObject(Schema.Struct({ $type: Schema.String }));

const validCid = (value: string) => {
  if (value.length > 128) {
    return false;
  }

  try {
    parseLink(value);

    return true;
  } catch {
    return false;
  }
};

const formats = {
  "at-identifier": Syntax.isAtIdentifierString,
  "at-uri": Syntax.isAtUriString,
  cid: validCid,
  datetime: Syntax.isDatetimeStringLenient,
  did: Syntax.isValidDid,
  handle: Syntax.isValidHandle,
  language: Syntax.isValidLanguage,
  nsid: Syntax.isValidNsid,
  "record-key": Syntax.isValidRecordKey,
  tid: Syntax.isValidTid,
  uri: Syntax.isValidUri,
};

const parseFormat = Schema.decodeUnknownSync(
  Schema.Literals(Object.keys(formats))
);

export const lexString = (definition: LexString) => {
  const {
    format,
    minLength = 0,
    maxLength = Infinity,
    minGraphemes = 0,
    maxGraphemes = Infinity,
  } = definition;

  if (format !== undefined) {
    parseFormat(format);
  }

  const validate = format === undefined ? undefined : formats[format];

  if (
    validate === undefined &&
    definition.const === undefined &&
    definition.enum === undefined &&
    minLength === 0 &&
    maxLength === Infinity &&
    minGraphemes === 0 &&
    maxGraphemes === Infinity
  ) {
    return Schema.String;
  }

  return Schema.String.check(
    Schema.makeFilter(
      (value) => {
        if (definition.const !== undefined && definition.const !== value) {
          return false;
        }

        if (definition.enum !== undefined && !definition.enum.includes(value)) {
          return false;
        }

        if (value.length < minLength || value.length * 3 > maxLength) {
          const size = utf8Len(value);

          if (size < minLength || size > maxLength) {
            return false;
          }
        }

        if (minGraphemes > 0 || value.length > maxGraphemes) {
          const count = graphemeLen(value);

          if (count < minGraphemes || count > maxGraphemes) {
            return false;
          }
        }

        return validate === undefined || validate(value);
      },
      { expected: "Lexicon string constraints" }
    )
  );
};

export const Blob = lexObject(
  Schema.Struct({
    $type: Schema.Literal("blob"),
    mimeType: Schema.String,
    ref: Link,
    size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  })
);

export const XrpcErrorBody = lexObject(
  Schema.Struct({
    error: Schema.String,
    message: Schema.optionalKey(Schema.String),
  })
);
