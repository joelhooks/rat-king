import { DatabaseSync } from "node:sqlite";

import { Output } from "@rat-king/lexicon/mailbox.send";
import { Failure, SliceSource } from "@rat-king/remembers";
import { nodeCells } from "@rat-king/remembers/node-sqlite";
import { sha256 } from "@rat-king/remembers/pipeline";
import { search } from "@rat-king/remembers/recall";
import { sqliteLayer } from "@rat-king/remembers/sqlite";
import { Effect, Layer, Schema } from "effect";

const unavailable = () =>
  Effect.fail(new Failure({ code: "unavailable", operation: "fixture" }));

const source = SliceSource.of({
  defectCount: unavailable,
  page: unavailable,
  quote: () => Effect.succeed(null),
  read: unavailable,
});

export const deliver = (root: string, wire: string) => {
  using db = new DatabaseSync(`${root}/mail.sqlite`);
  db.exec(
    "CREATE TABLE IF NOT EXISTS receipts(seq INTEGER PRIMARY KEY, wire TEXT UNIQUE)"
  );
  db.prepare("INSERT OR IGNORE INTO receipts(wire) VALUES (?)").run(wire);

  return db.prepare("SELECT seq FROM receipts WHERE wire=?").get(wire)?.seq;
};

export const replay = Effect.fn("Fixture.replay")(function* replay(
  root: string
) {
  const directory = `${root}/remembers`;
  const control = `${directory}/control.sqlite`;
  const project = `${directory}/project-${yield* sha256("orchid")}.sqlite`;
  const cells = nodeCells(control, new Map([["orchid", project]]), true);

  const hits = yield* search({ project: "orchid", text: "fixture" }).pipe(
    Effect.provideService(SliceSource, source),
    Effect.provide(sqliteLayer(false).pipe(Layer.provide(cells)))
  );

  const mail = yield* Schema.decodeUnknownEffect(Output)({
    receipt: {
      message: { messageId: "3jzfcijpj2z2a", senderDid: "did:example:sender" },
      recipientDid: "did:example:recipient",
      seq: deliver(root, "retained-message"),
      state: "accepted",
    },
  });

  return {
    hits: hits.map(({ quotes, record }) => ({ quotes, record })),
    mail,
    owners: { recall: [control, project], speaks: [`${root}/mail.sqlite`] },
  };
});

export const application = () => {
  const effects = { model: 0, poll: 0, send: 0, wake: 0 };
  const handlers = new Map<string, () => void>();
  const resources = new Set<string>();
  const timers = new Map<number, () => void>();

  const dispatch = (key: string) => {
    const handler = handlers.get(key);
    handler?.();

    return handler === undefined ? "absent" : "handled";
  };

  const probe = () => {
    const actions = [...handlers.keys()];
    const queue = dispatch("night");
    const route = dispatch("/plans");
    const subscription = dispatch("slice");

    for (const [due, fire] of timers) {
      if (due <= 2 * 86_400_000) {
        fire();
      }
    }

    return {
      actions,
      effects,
      plan: [...resources],
      queue,
      route,
      subscription,
      timers: timers.size,
    };
  };

  return { effects, handlers, probe, resources, timers };
};
