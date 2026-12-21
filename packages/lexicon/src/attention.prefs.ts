import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Name = Runtime.lexString({
  maxLength: 128,
  minLength: 1,
  type: "string",
}).check(Schema.isPattern(/^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/u));

export type NameValue = typeof Name.Type;

export const Digest = Runtime.lexObject(
  Schema.Struct({
    minutes: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(1440)
    ),
    name: Name,
  }),
  true
);

export type DigestValue = typeof Digest.Type;

export const Group = Runtime.lexObject(
  Schema.Struct({
    group: Runtime.lexString({ maxLength: 256, minLength: 1, type: "string" }),
  }),
  true
);

export type GroupValue = typeof Group.Type;

export const Jev = Runtime.lexObject(
  Schema.Struct({
    judgment: Runtime.lexString({
      maxLength: 280,
      minLength: 1,
      type: "string",
    }),
    laterBp: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(10_000)
    ),
    nowBp: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(10_000)
    ),
  }),
  true
);

export type JevValue = typeof Jev.Type;

export const Model = Runtime.lexObject(
  Schema.Struct({
    body: Runtime.lexString({
      enum: ["never", "summary", "full"],
      type: "string",
    }).pipe(Schema.decodeTo(Schema.Literals(["never", "summary", "full"]))),
    jev: Schema.optionalKey(Jev),
    kind: Runtime.lexString({
      enum: ["none", "jev", "service"],
      type: "string",
    }).pipe(Schema.decodeTo(Schema.Literals(["none", "jev", "service"]))),
    service: Schema.optionalKey(
      Runtime.lexString({ maxLength: 256, minLength: 1, type: "string" }).check(
        Schema.isPattern(
          /^(?:did:[a-z]+:[^\s]+|[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*)$/u
        )
      )
    ),
    timeoutMs: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(600_000)
    ),
  }),
  true
).check(
  Schema.makeFilter(
    (value) => value.kind !== "jev" || value.jev !== undefined,
    { expected: "jev: required when kind is jev" }
  )
);

export type ModelValue = typeof Model.Type;

export const Match = Runtime.lexObject(
  Schema.Struct({
    from: Schema.optionalKey(
      Runtime.lexString({ maxLength: 129, minLength: 1, type: "string" }).check(
        Schema.isPattern(
          /^(?:[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*|[a-z][a-z0-9_/-]*\*|\*)$/u
        )
      )
    ),
    project: Schema.optionalKey(
      Runtime.lexString({ maxLength: 128, minLength: 1, type: "string" }).check(
        Schema.isPattern(/^[a-z][a-z0-9_-]*$/u)
      )
    ),
    type: Schema.optionalKey(
      Runtime.lexString({ maxLength: 256, minLength: 1, type: "string" })
    ),
  }),
  true
);

export type MatchValue = typeof Match.Type;

export const Rule = Runtime.lexObject(
  Schema.Struct({
    id: Runtime.lexString({
      maxLength: 64,
      minLength: 1,
      type: "string",
    }).check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/u)),
    match: Match,
    minutes: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(1440)
      )
    ),
    note: Schema.optionalKey(
      Runtime.lexString({ maxLength: 280, type: "string" })
    ),
    route: Runtime.lexString({
      enum: ["wake", "quiet", "digest", "hide"],
      type: "string",
    }).pipe(
      Schema.decodeTo(Schema.Literals(["wake", "quiet", "digest", "hide"]))
    ),
    until: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
  }),
  true
)
  .check(
    Schema.makeFilter(
      (value) => value.route !== "digest" || value.minutes !== undefined,
      { expected: "minutes: required when route is digest" }
    )
  )
  .check(
    Schema.makeFilter(
      (value) => !("minutes" in value) || value.route === "digest",
      { expected: "minutes: allowed only when route is digest" }
    )
  );

export type RuleValue = typeof Rule.Type;

export const Main = Runtime.lexObject(
  Schema.Struct({
    allow: Schema.Array(Name).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(256)
    ),
    digest: Schema.optionalKey(
      Schema.Array(Digest).check(Schema.isMinLength(0), Schema.isMaxLength(256))
    ),
    forward: Schema.Array(Name).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(256)
    ),
    log: Schema.Boolean,
    model: Model,
    mute: Schema.Array(
      Schema.Union([
        Runtime.lexObject(
          Schema.Struct({
            $type: Schema.Literal("sh.mschf.ratking.attention.prefs#thread"),
            thread: Runtime.lexString({
              maxLength: 256,
              minLength: 1,
              type: "string",
            }),
          }),
          true
        ),
        Runtime.lexObject(
          Schema.Struct({
            $type: Schema.Literal("sh.mschf.ratking.attention.prefs#group"),
            group: Runtime.lexString({
              maxLength: 256,
              minLength: 1,
              type: "string",
            }),
          }),
          true
        ),
      ])
    ).check(Schema.isMinLength(0), Schema.isMaxLength(256)),
    refuse: Schema.Array(Name).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(256)
    ),
    rules: Schema.optionalKey(
      Schema.Array(Rule).check(Schema.isMinLength(0), Schema.isMaxLength(32))
    ),
    version: Runtime.lexString({ const: "0.1", type: "string" }).pipe(
      Schema.decodeTo(Schema.Literal("0.1"))
    ),
  }),
  true
);

export type MainValue = typeof Main.Type;

export const Thread = Runtime.lexObject(
  Schema.Struct({
    thread: Runtime.lexString({ maxLength: 256, minLength: 1, type: "string" }),
  }),
  true
);

export type ThreadValue = typeof Thread.Type;
