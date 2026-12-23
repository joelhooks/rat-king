import { stripTypeScriptTypes } from "node:module";
import { Script } from "node:vm";

import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option, Schema } from "effect";

const Card = Schema.Struct({
  body: Schema.String,
  mailId: Schema.String,
  sender: Schema.String,
  senderLabel: Schema.optionalKey(Schema.String),
});

const Batch = Schema.fromJsonString(
  Schema.NullOr(
    Schema.Struct({ direct: Schema.Array(Card), quiet: Schema.Array(Card) })
  )
);

const Id = Schema.String.check(Schema.isPattern(/\S/u));

const loadT3Cards = Effect.gen(function* loadCards() {
  const fs = yield* FileSystem.FileSystem;

  const pinned = yield* Effect.forEach(
    ["relay-contract", "relay-mail"],
    (name) =>
      fs.readFileString(
        `${import.meta.dirname}/fixtures/t3-20261222.8-${name}.ts.txt`
      )
  );

  const source = stripTypeScriptTypes(pinned.join("\n"))
    .replaceAll(/^import .*$/gmu, "")
    .replaceAll(/^export /gmu, "");

  const script = new Script(
    `${source}\nJSON.stringify(relayMailForMessage({ id: "message", text }, undefined, null));`
  );

  return (text: string) =>
    Schema.decodeUnknownSync(Batch)(
      script.runInNewContext({
        MessageId: Id,
        NonBlankString: Id,
        Option,
        RunId: Id,
        Schema,
        ThreadId: Id,
        msg: String,
        text,
      })
    )?.direct ?? null;
}).pipe(Effect.provide(NodeServices.layer));

export const t3Cards = await Effect.runPromise(loadT3Cards);
