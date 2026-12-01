import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { AgentName } from "@rat-king/ratking-client/name";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Console,
  Effect,
  FileSystem,
  Layer,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { cliLogger } from "../src/main.ts";
import { captured, fakeMailbox, people, seeded } from "./fixture.ts";
import type { FakeIssuer } from "./fixture.ts";

const local = Effect.fn("Test.localRecipients")(function* local(
  issuer: FakeIssuer
) {
  const fs = yield* FileSystem.FileSystem;
  const who = yield* people;

  const mailbox = fakeMailbox([], undefined, undefined, issuer);

  const wiring = harness(
    yield* fs.makeTempDirectoryScoped(),
    mailbox.http,
    [],
    { secrets: seeded(who) }
  );

  const output = captured();

  const use = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* attached() {
      yield* Inbox.use((inbox) => inbox.attach("tester"));

      return yield* program;
    }).pipe(
      Effect.provide(Layer.merge(wiring, cliLogger)),
      Effect.provideService(Console.Console, output.console)
    );

  return { mailbox, output, use };
});

const unknown = { body: { error: "NotRegistered" }, status: 404 };

const count = Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 2 }));

it.live.prop(
  "send, ask and reply refuse a definite directory miss before sealing, naming the nearest live name",
  [
    Arbitrary.schema(Schema.Literals(["send", "ask", "reply"])),
    Arbitrary.schema(count),
  ],
  ([operation, suffix]) =>
    Effect.gen(function* refused() {
      const live = `row${suffix}`;
      const typo = `rou${suffix}`;

      const entry = {
        authentication: [],
        id: `did:web:${live}.agents.example.invalid`,
        keyAgreement: [],
        verificationMethod: [],
      };

      const { mailbox, use } = yield* local({
        liveNames: [
          { did: entry.id, document: entry, name: live, status: "live" },
          { did: entry.id, document: entry, name: typo, status: "idle" },
        ],
        peers: () => Effect.succeed(unknown),
      });

      const result = yield* use(
        RatKing.use(
          (ratking) =>
            ({
              ask: ratking.ask(typo, "question").pipe(Effect.asVoid),
              reply: ratking
                .reply("3mxcx45mn7sex", "answer", { to: typo })
                .pipe(Effect.asVoid),
              send: ratking.send(typo, "message").pipe(Effect.asVoid),
            })[operation]
        ).pipe(Effect.flip)
      );

      expect(result).toMatchObject({ code: "UnknownName" });
      expect(result.reason).toContain(`did you mean ${live}?`);
      expect(mailbox.sends).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 15 } }
);

it.live.prop(
  "drops only definitive unknown copies and retries an inconclusive lookup before caching its first success for encrypted sends",
  [Arbitrary.schema(AgentName), Arbitrary.schema(count)],
  ([name, sends]) =>
    Effect.gen(function* batch() {
      const primary = `to-${name.slice(0, 26).replaceAll("/", "-")}`;
      const primaryDid = `did:web:${primary}.agents.example.invalid`;
      const peer = yield* identity(primaryDid);
      const publicDocument = yield* document(peer);

      const wireDocument = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json)
      )(JSON.stringify(publicDocument));

      const calls: string[] = [];
      const copyDid = "did:web:cc-missing.agents.example.invalid";
      const acceptedDids: string[] = [];
      let dropped = 0;

      const { mailbox, output, use } = yield* local({
        peers: (did) =>
          Effect.sync(() => {
            calls.push(did);

            if (did === copyDid) {
              return unknown;
            }

            return calls.filter((attempt) => attempt === did).length === 1
              ? { body: { error: "MailboxUnavailable" }, status: 503 }
              : { body: { document: wireDocument }, status: 200 };
          }),
      });

      yield* use(
        Effect.gen(function* sendBatch() {
          const ratking = yield* RatKing;

          for (let index = 0; index < sends; index += 1) {
            const start = calls.length;

            const delivered = yield* ratking.send(primary, "fixture message", {
              cc: ["cc-missing"],
              encrypt: index !== 0,
            });

            const checkedCopy = calls.slice(start).includes(copyDid);

            acceptedDids.push(primaryDid);

            if (checkedCopy) {
              dropped += 1;

              expect(delivered.droppedCc).toEqual(["cc-missing"]);
            } else {
              expect(index).toBe(0);
              expect(delivered.droppedCc).toBeUndefined();

              acceptedDids.push(copyDid);
            }

            expect(delivered.directoryUnchecked).toBe(
              index === 0 ? true : undefined
            );
          }
        })
      );

      expect(calls.filter((did) => did === primaryDid)).toHaveLength(2);
      expect(
        mailbox.sends.map((envelope) => envelope.aad.recipientDid)
      ).toEqual(acceptedDids);
      expect(
        output.stderr.filter((line) => line.includes("CC skipped"))
      ).toHaveLength(dropped);
      expect(
        output.stderr.filter((line) =>
          line.includes("directory check unavailable")
        )
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.live(
  "a hanging lookup opens the gate for remaining cold recipients",
  () =>
    Effect.gen(function* hanging() {
      const lookups: string[] = [];

      const { mailbox, use } = yield* local({
        peers: (did) =>
          Effect.sync(() => {
            lookups.push(did);
          }).pipe(Effect.andThen(Effect.never)),
      });

      const cc = Array.from({ length: 9 }, (_, index) => `copy${index}`);

      const delivered = yield* use(
        RatKing.use((ratking) =>
          ratking.send("cold", "fixture message", { cc, encrypt: false })
        )
      );

      expect(delivered.directoryUnchecked).toBe(true);
      expect(delivered.droppedCc).toBeUndefined();
      expect(mailbox.sends).toHaveLength(10);
      expect(lookups).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  15_000
);

it.live(
  "warm documents bypass preflight and a refused copy stays out of delivered recipients",
  () =>
    Effect.gen(function* warm() {
      const who = yield* people;
      const lookups: string[] = [];

      const { mailbox, use } = yield* local({
        peers: (did) =>
          Effect.sync(() => {
            lookups.push(did);

            return unknown;
          }),
        unregisteredAtAdmission: new Set([who.other.did]),
      });

      const delivered = yield* use(
        Effect.gen(function* send() {
          const directory = yield* Directory;
          const ratking = yield* RatKing;

          yield* directory.record("peer", who.peerDocument);
          yield* directory.record("other", who.otherDocument);

          return yield* ratking.send("peer", "fixture message", {
            cc: ["other"],
          });
        })
      );

      expect(lookups).toEqual([]);
      expect(delivered.droppedCc).toEqual(["other"]);
      expect(delivered.recipients?.map(({ name }) => name)).toEqual(["peer"]);
      expect(mailbox.sends).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live.prop(
  "an inconclusive directory answer warns once, permits cold plaintext and never downgrades cold encryption",
  [
    Arbitrary.schema(Schema.Literals([404, 503])),
    Arbitrary.schema(count),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([status, copies, encrypt]) =>
    Effect.gen(function* failOpen() {
      const { mailbox, output, use } = yield* local({
        peers: () =>
          Effect.succeed({
            body: {
              error: status === 404 ? "DocumentNotFound" : "NotRegistered",
            },
            status,
          }),
      });

      const cc = Array.from({ length: copies }, (_, index) => `copy${index}`);

      const result = yield* use(
        RatKing.use((ratking) =>
          ratking.send("cold", "fixture message", { cc, encrypt })
        ).pipe(Effect.result)
      );

      expect(
        output.stderr.filter((line) =>
          line.includes("directory check unavailable")
        )
      ).toHaveLength(1);

      if (encrypt) {
        expect(Result.isFailure(result)).toBe(true);
        expect(mailbox.sends).toEqual([]);

        return;
      }

      expect(Result.isSuccess(result)).toBe(true);
      expect(
        Result.isSuccess(result) && result.success.directoryUnchecked
      ).toBe(true);
      expect(
        mailbox.sends.map((envelope) => envelope.aad.recipientDid)
      ).toEqual(
        ["cold", ...cc].map((name) => `did:web:${name}.agents.example.invalid`)
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);
