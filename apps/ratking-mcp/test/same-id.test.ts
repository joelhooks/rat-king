import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { CLOSED, localId } from "@rat-king/ratking-client/shared-id";
import { Console, Effect, FileSystem, Layer, Schema } from "effect";
import { expect } from "vitest";

import {
  ownIdentity,
  prepare,
} from "../../../packages/mailbox-client/src/index.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { HoldWriter } from "../../ratking-cli/src/held-output.ts";
import { runRatking } from "../../ratking-cli/src/main.ts";
import { Wiring } from "../../ratking-cli/src/session.ts";
import {
  captured,
  captureHeld,
  ENDPOINT,
  fakeMailbox,
  mail,
  people,
  seeded,
  SERVICE,
  socketLayer,
} from "../../ratking-cli/test/fixture.ts";
import type { Mail, People } from "../../ratking-cli/test/fixture.ts";
import { stdio } from "./stdio.ts";

const Sender = Schema.Literals(["other", "peer"]);

const Listed = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({ body: Schema.String, id: Schema.String })
  ),
});

const Read = Schema.Struct({
  message: Schema.Struct({ body: Schema.String, id: Schema.String }),
});

const Delivered = Schema.Struct({
  delivered: Schema.Struct({ to: Schema.String }),
});

const idOf = ({ event }: Mail) => event.envelope.aad.messageId;

const didOf = ({ event }: Mail) => event.envelope.aad.senderDid;

const world = Effect.fn("Test.world")(function* world(
  who: People,
  mails: readonly Mail[]
) {
  const fake = fakeMailbox(mails);

  const state = yield* FileSystem.FileSystem.use((fs) =>
    fs.makeTempDirectoryScoped()
  );

  const wiring = harness(state, fake.http, [], {
    secrets: seeded(who),
  }).pipe(Layer.provideMerge(socketLayer));

  yield* Directory.use((directory) =>
    Effect.all([
      directory.record("peer", who.peerDocument),
      directory.record("other", who.otherDocument),
    ])
  ).pipe(Effect.provide(wiring));

  const cli = Effect.fn("Test.cli")(function* cli(args: readonly string[]) {
    const out = captured();
    const previous = process.exitCode;

    yield* runRatking([...args, "--as", "tester", "--json"]).pipe(
      Effect.provideService(Console.Console, out.console),
      Effect.provideService(HoldWriter, captureHeld(out)),
      Effect.provideService(Wiring, wiring),
      Effect.ensuring(
        Effect.sync(() => {
          process.exitCode = previous;
        })
      )
    );

    return [...out.stdout, ...out.stderr].join("\n");
  });

  const answered = Effect.fn("Test.answered")(function* answered(
    from: typeof Sender.Type
  ) {
    const reader = yield* prepare({
      endpoint: ENDPOINT,
      own: yield* ownIdentity(who[from]),
      peers: [who.testerDocument],
      serviceDid: SERVICE,
    }).pipe(Effect.provide(wiring));

    return yield* Effect.forEach(
      fake.sends.filter(({ aad }) => aad.recipientDid === who[from].did),
      (envelope) =>
        reader.open(envelope).pipe(Effect.map(({ replyTo }) => replyTo))
    );
  });

  return {
    answered,
    cli,
    fake,
    mcp: <A, E, R>(
      use: (
        client: Effect.Success<ReturnType<typeof stdio>>
      ) => Effect.Effect<A, E, R>
    ) =>
      stdio("tester").pipe(
        Effect.flatMap(use),
        Effect.scoped,
        Effect.provide(wiring)
      ),
  };
});

const list = (client: Effect.Success<ReturnType<typeof stdio>>) =>
  client.call("inbox", { after: 1 });

const pair = Effect.fn("Test.pair")(function* pair(first: "other" | "peer") {
  const who = yield* people;
  const second = first === "peer" ? "other" : "peer";

  const one = yield* mail(
    who,
    1,
    "accepted",
    { body: first },
    { sender: first }
  );

  const id = idOf(one);

  const two = yield* mail(
    who,
    2,
    "accepted",
    { body: second },
    { id, sender: second }
  );

  return { id, mails: [one, two], second, who };
});

it.live.prop(
  "MCP acknowledges, reads and answers mail nobody shares an id with, however long the mailbox and wherever the open message sits, with or without a listing first",
  {
    listed: Schema.Boolean,
    open: Schema.Literals(["first", "last"]),
    total: Schema.Literals([2, 200, 201, 230]),
  },
  ({ listed, open, total }) =>
    Effect.gen(function* prove() {
      const who = yield* people;
      const place = open === "first" ? 1 : total;

      const mails = yield* Effect.forEach(
        Array.from({ length: total }, (_, index) => index + 1),
        (seq) =>
          mail(who, seq, seq === place ? "accepted" : "acked", {
            body: `mail ${seq}`,
          })
      );

      const { answered, mcp } = yield* world(who, mails);
      const target = mails[place - 1];

      if (target === undefined) {
        return yield* Effect.die("no such mail");
      }

      const id = idOf(target);

      return yield* mcp((client) =>
        Effect.gen(function* useMail() {
          if (listed) {
            yield* client.call("inbox", { after: 0 });
          }

          expect(yield* client.call("read", { id })).toMatchObject({
            message: { body: `mail ${place}`, id },
          });

          for (const message of ["one", "two"]) {
            expect(
              yield* client.call("reply", {
                message,
                replyTo: id,
                summary: "s",
              })
            ).toMatchObject({ delivered: { to: "peer" } });
          }

          const answer = { messageId: id, senderDid: who.peer.did };
          expect(yield* answered("peer")).toEqual([answer, answer]);
          expect(yield* client.call("ack", { ids: [id, id] })).toEqual({
            acked: [id, id],
          });
          expect(target.state).toBe("acked");
        })
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 120_000 }
);

it.live.prop(
  "when two senders share an id, MCP refuses the id and names both messages, even in a new process that listed only one; each message's own id reads, answers and acknowledges that message alone",
  { first: Sender, restart: Schema.Boolean, target: Sender },
  ({ first, restart, target }) =>
    Effect.gen(function* prove() {
      const { id, mails, who } = yield* pair(first);
      const { answered, fake, mcp } = yield* world(who, mails);
      const own = localId(id, who[target].did);

      const check = (client: Effect.Success<ReturnType<typeof stdio>>) =>
        Effect.gen(function* proveIds() {
          for (const [tool, args] of [
            ["ack", { ids: [id] }],
            ["read", { id }],
            ["reply", { message: "m", replyTo: id, summary: "s" }],
            ["thread", { id }],
          ] as const) {
            const refused = JSON.stringify(yield* client.call(tool, args));

            for (const { did } of [who.peer, who.other]) {
              expect(refused).toContain(localId(id, did));
            }
          }

          expect(fake.sends).toHaveLength(0);
          expect(mails.map(({ state }) => state)).toEqual([
            "accepted",
            "accepted",
          ]);

          expect(
            (yield* client
              .call("read", { id: own })
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Read)))).message
              .body
          ).toBe(target);

          for (const args of [{ replyTo: own }, { replyTo: id, to: target }]) {
            const { delivered } = yield* client
              .call("reply", { ...args, message: "m", summary: "s" })
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Delivered)));

            expect(delivered.to).toBe(target);
            expect((yield* answered(target)).at(-1)).toEqual({
              messageId: id,
              senderDid: who[target].did,
            });
          }

          expect(yield* client.call("ack", { ids: [own] })).toEqual({
            acked: [own],
          });
          expect(
            mails.flatMap((item) =>
              item.state === "acked" ? [didOf(item)] : []
            )
          ).toEqual([who[target].did]);
        });

      if (restart) {
        const shown = yield* mcp(list).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Listed))
        );

        expect(shown.messages).toHaveLength(1);

        return yield* mcp(check);
      }

      return yield* mcp((client) =>
        list(client).pipe(Effect.andThen(check(client)))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 120_000 }
);

it.live.prop(
  "when two senders share an id, the command line refuses the id and names both messages; even if the first was read before the second arrived; each message's own id, or the sender's name, reaches that message alone",
  { first: Sender, seen: Schema.Boolean, target: Sender },
  ({ first, seen, target }) =>
    Effect.gen(function* prove() {
      const { id, mails, who } = yield* pair(first);

      const arrived = mails.slice(0, seen ? 1 : 2);
      const { answered, cli, fake } = yield* world(who, arrived);

      if (seen) {
        expect(yield* cli(["inbox", "--hold"])).toContain(id);
        expect(yield* cli(["read", id])).toContain(`"body":"${first}"`);
        arrived.push(...mails.slice(1));
      }

      const own = localId(id, who[target].did);

      for (const command of [
        ["read", id],
        ["thread", id],
        ["reply", id, "--body", "m"],
      ]) {
        const refused = yield* cli(command);

        for (const { did } of [who.peer, who.other]) {
          expect(refused).toContain(localId(id, did));
        }
      }

      expect(fake.sends).toHaveLength(0);
      expect(yield* cli(["read", own])).toContain(`"body":"${target}"`);

      for (const [ref, ...to] of [[own], [id, "--to", target]] as const) {
        yield* cli(["reply", ref, "--body", "m", ...to]);
        expect((yield* answered(target)).at(-1)).toEqual({
          messageId: id,
          senderDid: who[target].did,
        });
      }

      expect(fake.sends).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 120_000 }
);

const spoiled = (item: Mail): Mail => ({
  ...item,
  event: {
    ...item.event,
    envelope: {
      ...item.event.envelope,
      ciphertext: item.event.envelope.ciphertext.map((byte) => 255 - byte),
    },
  },
});

it.live.prop(
  "a reply to an id that a second person also used is refused even if that person's message can't be opened, and naming the other one works",
  { closed: Sender, first: Sender, through: Schema.Literals(["cli", "mcp"]) },
  ({ closed, first, through }) =>
    Effect.gen(function* prove() {
      const { id, mails, who } = yield* pair(first);

      const { answered, cli, fake, mcp } = yield* world(
        who,
        mails.map((item) =>
          didOf(item) === who[closed].did ? spoiled(item) : item
        )
      );

      const reply = (to?: string) =>
        through === "cli"
          ? cli([
              "reply",
              id,
              "--body",
              "m",
              ...(to === undefined ? [] : ["--to", to]),
            ])
          : mcp((client) =>
              client
                .call("reply", {
                  message: "m",
                  replyTo: id,
                  summary: "s",
                  ...(to === undefined ? undefined : { to }),
                })
                .pipe(Effect.map((result) => JSON.stringify(result)))
            );

      const refused = yield* reply();

      for (const { did } of [who.peer, who.other]) {
        expect(refused).toContain(localId(id, did));
      }

      expect(refused).toContain(CLOSED);
      expect(yield* reply(closed)).toContain("AmbiguousId");
      expect(fake.sends).toHaveLength(0);

      const open = closed === "peer" ? "other" : "peer";
      yield* reply(open);
      expect(yield* answered(open)).toEqual([
        { messageId: id, senderDid: who[open].did },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 120_000 }
);
