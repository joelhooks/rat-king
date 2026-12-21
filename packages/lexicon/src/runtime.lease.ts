import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Claude = Runtime.lexObject(
  Schema.Struct({
    executionId: Schema.optionalKey(Schema.String),
    paneId: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
  })
);

export type ClaudeValue = typeof Claude.Type;

export const Codex = Runtime.lexObject(
  Schema.Struct({
    executionId: Schema.optionalKey(Schema.String),
    paneId: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
  })
);

export type CodexValue = typeof Codex.Type;

export const Main = Runtime.lexObject(
  Schema.Struct({
    did: Runtime.lexString({ format: "did", type: "string" }).pipe(
      Schema.brand("Lexicon:did")
    ),
    expiresAt: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    generation: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
    harness: Schema.Union([
      Runtime.lexObject(
        Schema.Struct({
          $type: Schema.Literal("sh.mschf.ratking.runtime.lease#pi"),
          executionId: Schema.optionalKey(Schema.String),
          paneId: Schema.optionalKey(Schema.String),
          sessionId: Schema.optionalKey(Schema.String),
        })
      ),
      Runtime.lexObject(
        Schema.Struct({
          $type: Schema.Literal("sh.mschf.ratking.runtime.lease#claude"),
          executionId: Schema.optionalKey(Schema.String),
          paneId: Schema.optionalKey(Schema.String),
          sessionId: Schema.optionalKey(Schema.String),
        })
      ),
      Runtime.lexObject(
        Schema.Struct({
          $type: Schema.Literal("sh.mschf.ratking.runtime.lease#codex"),
          executionId: Schema.optionalKey(Schema.String),
          paneId: Schema.optionalKey(Schema.String),
          sessionId: Schema.optionalKey(Schema.String),
        })
      ),
      Runtime.lexObject(
        Schema.Struct({
          $type: Schema.Literal("sh.mschf.ratking.runtime.lease#opencode"),
          executionId: Schema.optionalKey(Schema.String),
          paneId: Schema.optionalKey(Schema.String),
          sessionId: Schema.optionalKey(Schema.String),
        })
      ),
      Runtime.lexObject(
        Schema.Struct({
          $type: Schema.Literal("sh.mschf.ratking.runtime.lease#other"),
          executionId: Schema.optionalKey(Schema.String),
          kind: Schema.String,
          paneId: Schema.optionalKey(Schema.String),
          sessionId: Schema.optionalKey(Schema.String),
        })
      ),
      Runtime.TaggedMap.check(
        Schema.makeFilter(
          (value) =>
            ![
              "sh.mschf.ratking.runtime.lease#pi",
              "sh.mschf.ratking.runtime.lease#claude",
              "sh.mschf.ratking.runtime.lease#codex",
              "sh.mschf.ratking.runtime.lease#opencode",
              "sh.mschf.ratking.runtime.lease#other",
            ].includes(value.$type),
          { expected: "unknown union tag only" }
        )
      ),
    ]),
    issuedAt: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
    leaseId: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    renders: Schema.optionalKey(
      Schema.Array(Schema.String).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(9_007_199_254_740_991)
      )
    ),
  })
);

export type MainValue = typeof Main.Type;

export const Opencode = Runtime.lexObject(
  Schema.Struct({
    executionId: Schema.optionalKey(Schema.String),
    paneId: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
  })
);

export type OpencodeValue = typeof Opencode.Type;

export const Other = Runtime.lexObject(
  Schema.Struct({
    executionId: Schema.optionalKey(Schema.String),
    kind: Schema.String,
    paneId: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
  })
);

export type OtherValue = typeof Other.Type;

export const Pi = Runtime.lexObject(
  Schema.Struct({
    executionId: Schema.optionalKey(Schema.String),
    paneId: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
  })
);

export type PiValue = typeof Pi.Type;
