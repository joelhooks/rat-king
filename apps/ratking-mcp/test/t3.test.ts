import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { secretName } from "@rat-king/ratking-client/name";
import { SecretKind } from "@rat-king/ratking-client/secret-guard";
import { enrolThread } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  ConfigProvider,
  Console,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import {
  ownIdentity,
  PayloadJson,
  prepare,
} from "../../../packages/mailbox-client/src/index.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  Seed,
  secretOf,
} from "../../../packages/ratking-client/test/secret-inputs.ts";
import { runRatking } from "../../ratking-cli/src/main.ts";
import { Wiring } from "../../ratking-cli/src/session.ts";
import { Cwd } from "../../ratking-cli/src/t3.ts";
import {
  captured,
  ENDPOINT,
  fakeMailbox,
  mail,
  people,
  peopleFor,
  SERVICE,
} from "../../ratking-cli/test/fixture.ts";
import { stdio } from "./stdio.ts";

const hex = Arbitrary.schema(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{7}$/u))
);

const runs = { arbitrary: { runs: 3 }, timeout: 60_000 };

const checkout = Effect.gen(function* checkout() {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  const cwd = `${home}/sample`;
  yield* fs.makeDirectory(`${cwd}/.git`, { recursive: true });

  return { cwd, home };
});

const environment = (home: string, thread: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        HOME: home,
        RATKING_NAME: "sample/desk",
        T3CODE_THREAD_ID: thread,
      },
    })
  );

it.live.prop(
  "concurrent T3 servers enroll distinct signers and deliver literal shell text to the recipient",
  [hex],
  ([tail]) =>
    Effect.gen(function* parallel() {
      const { cwd, home } = yield* checkout;
      const who = yield* people;
      const secrets = new Map<string, string>();
      yield* Effect.forEach(
        ["a", "b"],
        (prefix) => {
          const thread = `${prefix}${tail}`;
          const own = `sample/t3-${thread}`;
          const fake = fakeMailbox([]);
          const message = `\`printf '$HOME'\` "$(whoami)" \\ \n🐀\n${thread}`;

          return Effect.gen(function* deliver() {
            const directory = yield* Directory;
            yield* directory.record("peer", who.peerDocument);
            const client = yield* stdio({ cwd, thread });
            expect(yield* client.call("inbox")).toHaveProperty(
              "why",
              expect.stringContaining("not enrolled")
            );
            expect(secrets.has(secretName(own))).toBe(false);
            expect(
              yield* client.call("send", {
                as: "sample/desk",
                message,
                name: "sample/desk",
                summary: "literal",
                to: "peer",
              })
            ).toHaveProperty("delivered");
            const [envelope] = fake.sends;

            if (envelope === undefined) {
              expect.fail("missing send");
            }

            expect(envelope.aad.senderDid).toBe(
              `did:web:sample.t3-${thread}.agents.example.invalid`
            );

            const sender = yield* directory.resolve(own);

            const peer = yield* prepare({
              endpoint: ENDPOINT,
              own: yield* ownIdentity(who.peer),
              peers: [sender.document],
              serviceDid: SERVICE,
            });

            const opened = yield* peer.open(envelope);
            expect(opened.encrypted).toBe(true);
            expect(
              yield* Schema.decodeEffect(PayloadJson)(opened.body)
            ).toMatchObject({ body: message });
          }).pipe(
            Effect.provide(
              harness(`${home}/${prefix}`, fake.http, [], {
                encrypt: true,
                secrets,
              }).pipe(Layer.provideMerge(environment(home, thread)))
            )
          );
        },
        { concurrency: 2 }
      );
      expect([...secrets.keys()].toSorted()).toEqual([
        secretName(`sample/t3-a${tail}`),
        secretName(`sample/t3-b${tail}`),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "T3 send preserves the client credential and addressed-copy refusals",
  [SecretKind, Seed, hex],
  ([kind, seed, tail]) =>
    Effect.gen(function* guard() {
      const { cwd, home } = yield* checkout;
      const thread = `a${tail}`;
      const fake = fakeMailbox([]);
      const who = yield* people;
      yield* Effect.gen(function* exercise() {
        const directory = yield* Directory;
        yield* directory.record("peer", who.peerDocument);
        yield* directory.record("other", who.otherDocument);
        const client = yield* stdio({ cwd, thread });
        const send = { summary: "note", to: "peer" };
        expect(
          yield* client.call("send", {
            ...send,
            encrypt: true,
            message: secretOf(kind, seed),
          })
        ).toHaveProperty("failed", "SecretInMessage");
        expect(
          yield* client.call("send", {
            ...send,
            cc: ["other"],
            message: "@other please respond",
          })
        ).toHaveProperty("failed", "AskAimedAtCc");
        expect(fake.sends).toHaveLength(0);
      }).pipe(
        Effect.provide(
          harness(home, fake.http).pipe(
            Layer.provideMerge(environment(home, thread))
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "T3 rejects a reserved alias before touching a signing key",
  [hex],
  ([tail]) =>
    Effect.gen(function* alias() {
      const { cwd, home } = yield* checkout;
      const thread = `a${tail}`;
      const secrets = new Map<string, string>();
      const fake = fakeMailbox([]);

      const response = yield* stdio({ cwd, thread }).pipe(
        Effect.flatMap((client) =>
          client.call("send", { message: "hello", summary: "test", to: "peer" })
        ),
        Effect.provide(
          harness(home, fake.http, [], {
            reserved: {
              "sample/desk": {
                aliases: [`sample/t3-${thread}`],
                did: "did:web:desk.example.invalid",
              },
            },
            secrets,
          }).pipe(Layer.provideMerge(environment(home, thread)))
        )
      );

      expect(response).toHaveProperty(
        "why",
        expect.stringContaining("reserved name")
      );
      const fs = yield* FileSystem.FileSystem;
      expect(
        yield* fs.exists(
          `${home}/.local/state/rats-nest/t3-seats/${thread}.json`
        )
      ).toBe(false);
      expect(secrets.size).toBe(0);
      expect(fake.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "active legacy seats keep their signer, reserved aliases and mismatched re-enrollments are refused",
  [hex],
  ([tail]) =>
    Effect.gen(function* seats() {
      const { cwd, home } = yield* checkout;
      const fs = yield* FileSystem.FileSystem;
      const thread = `a${tail}-1111-4222-8333-0123456789ab`;
      const row = `t3-abcde${tail}`;
      const name = `sample/${row}`;
      const folder = `${home}/.local/state/rats-nest/t3-seats`;
      yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
      const file = `${folder}/${thread}.json`;
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          enrolledAt: "2026-05-01T00:00:00.000Z",
          lane: "t3",
          name,
          project: "sample",
          row,
          threadId: thread,
        }),
        { mode: 0o600 }
      );
      const who = yield* people;
      const fake = fakeMailbox([]);

      const attempt = (reserved: boolean) =>
        Effect.gen(function* trySeat() {
          yield* (yield* Directory).record("peer", who.peerDocument);
          const client = yield* stdio({ cwd, thread });

          return yield* client.call("send", {
            message: "hello",
            summary: "hello",
            to: "peer",
          });
        }).pipe(
          Effect.provide(
            harness(home, fake.http, [], {
              reserved: reserved
                ? {
                    "sample/desk": {
                      aliases: [name],
                      did: "did:web:desk.example.invalid",
                    },
                  }
                : {},
              secrets: new Map(),
            }).pipe(Layer.provideMerge(environment(home, thread)))
          )
        );

      expect(yield* attempt(true)).toHaveProperty(
        "why",
        expect.stringContaining("reserved name")
      );
      expect(yield* attempt(false)).toHaveProperty("delivered");
      expect(fake.sends[0]?.aad.senderDid).toBe(
        `did:web:sample.${row}.agents.example.invalid`
      );
      const retired = `${folder}/retired/relay`;
      yield* fs.makeDirectory(retired, { mode: 0o700, recursive: true });
      yield* fs.rename(file, `${retired}/${thread}.json`);
      expect(yield* attempt(false)).toHaveProperty(
        "why",
        expect.stringContaining("conflicts with the thread id")
      );
      expect(fake.sends).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "lost admission receipts leave review-only letters, never parked mail or automatic replays after recovery",
  [hex],
  ([tail]) =>
    Effect.gen(function* lostReceipts() {
      const { cwd, home } = yield* checkout;
      const fs = yield* FileSystem.FileSystem;
      const thread = `b${tail}`;
      const name = `sample/t3-${thread}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const incoming = yield* mail(who, 1, "accepted", {
        body: "question",
        cc: [],
        kind: "ask",
        to: name,
      });

      const settled = yield* mail(who, 2, "acked", {
        body: "closed",
        cc: [],
        kind: "ask",
        to: name,
      });

      const fake = fakeMailbox([incoming, settled]);
      let down = true;

      const http = HttpClient.make((request) => {
        const response = fake.http.execute(request);

        return down && request.url.endsWith(".send")
          ? response.pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { error: "MailboxUnavailable" },
                    { status: 503 }
                  )
                )
              )
            )
          : response;
      });

      const secrets = new Map([[secretName(name), JSON.stringify(who.tester)]]);
      yield* Effect.gen(function* exercise() {
        yield* enrolThread(thread, cwd);
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });
        const replyTo = incoming.event.envelope.aad.messageId;
        expect(yield* client.call("pending")).toMatchObject({
          pending: [{ id: replyTo }],
        });
        yield* client.call("read", {
          id: settled.event.envelope.aad.messageId,
        });
        expect(yield* client.call("pending")).toMatchObject({
          pending: [{ id: replyTo }],
        });

        const folder = `${home}/.local/state/rats-nest/t3-dead-letters`;

        expect(
          yield* client.call("reply", {
            message: "mistaken recipient",
            replyTo,
            summary: "test",
            to: "other",
          })
        ).toMatchObject({
          failed: "ReplyRecipientMismatch",
          next: "Leave out to: or correct it and try the reply again. Nothing was sent.",
        });
        expect(yield* fs.exists(folder)).toBe(false);
        expect(fake.sends).toHaveLength(0);
        expect(yield* client.call("pending")).toMatchObject({
          pending: [{ id: replyTo }],
        });

        for (const kind of ["send", "ask", "reply"]) {
          const result = yield* client.call(kind, {
            message: kind,
            summary: "test",
            ...(kind === "reply" ? { replyTo } : { to: "peer" }),
          });

          expect(result).toHaveProperty("failed", "Uncertain");
          expect(result).toHaveProperty(
            "next",
            expect.stringContaining("Do not replay")
          );
          expect(result).toHaveProperty(
            "why",
            expect.stringContaining("may or may not have arrived")
          );
          expect(result).not.toHaveProperty("delivered");
        }

        const files = yield* fs.readDirectory(folder);
        expect(files).toHaveLength(3);

        const letters = yield* Effect.all(
          files.map((file) =>
            fs.readFileString(`${folder}/${file}`).pipe(
              Effect.flatMap(
                Schema.decodeEffect(
                  Schema.fromJsonString(
                    Schema.Struct({
                      disposition: Schema.Literal("review-only"),
                      failure: Schema.Literal("Uncertain"),
                      send: Schema.Struct({
                        body: Schema.String,
                        thread: Schema.String,
                      }),
                    })
                  )
                )
              )
            )
          )
        );

        expect(
          letters
            .map((letter) => letter.send)
            .toSorted((a, b) => a.body.localeCompare(b.body))
        ).toEqual(["ask", "reply", "send"].map((body) => ({ body, thread })));

        expect(yield* fs.exists(`${home}/outbox`)).toBe(false);
        const sender = yield* (yield* Directory).resolve(name);

        const peer = yield* prepare({
          endpoint: ENDPOINT,
          own: yield* ownIdentity(who.peer),
          peers: [sender.document],
          serviceDid: SERVICE,
        });

        for (const envelope of fake.sends) {
          expect((yield* peer.open(envelope)).encrypted).toBe(true);
        }

        const count = fake.sends.length;
        expect(
          new Set(fake.sends.map((entry) => entry.aad.messageId)).size
        ).toBe(3);
        down = false;
        yield* client.call("pending");
        expect(
          yield* client.call("send", {
            message: "fresh",
            summary: "fresh",
            to: "peer",
          })
        ).toHaveProperty("delivered");
        expect(fake.sends).toHaveLength(count + 1);
      }).pipe(
        Effect.provide(
          harness(home, http, [], { encrypt: true, secrets }).pipe(
            Layer.provideMerge(environment(home, thread))
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { ...runs, timeout: 120_000 }
);

it.live.prop(
  "MCP and CLI ask writers keep each other's questions visible to the same running server",
  [hex],
  ([tail]) =>
    Effect.gen(function* sharedJournal() {
      const { cwd, home } = yield* checkout;
      const thread = `b${tail}`;
      const who = yield* people;
      const fake = fakeMailbox([]);
      const secrets = new Map<string, string>();

      const wiring = () =>
        harness(home, fake.http, [], { secrets }).pipe(
          Layer.provideMerge(environment(home, thread))
        );

      yield* Effect.gen(function* exercise() {
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });

        const ask = (message: string) =>
          client.call("ask", { message, summary: message, to: "peer" });

        expect(yield* ask("first")).toHaveProperty("delivered");
        const capture = captured();
        yield* runRatking([
          "ask",
          "--to",
          "peer",
          "--body",
          "second",
          "--summary",
          "second",
          "--json",
        ]).pipe(
          Effect.provideService(Console.Console, capture.console),
          Effect.provideService(Cwd, cwd),
          Effect.provideService(Wiring, Layer.fresh(wiring()))
        );
        expect(capture.stdout.join("")).toContain("delivered");
        expect(yield* ask("third")).toHaveProperty("delivered");
        expect(fake.sends).toHaveLength(3);
        const result = yield* client.call("pending");

        const { pending } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            pending: Schema.Array(Schema.Struct({ id: Schema.String })),
          })
        )(result);

        expect(pending.map((item) => item.id).toSorted()).toEqual(
          fake.sends.map((item) => item.aad.messageId).toSorted()
        );
      }).pipe(Effect.provide(wiring()));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "stopping a T3 server during admission saves a review-only dead letter without parking the message",
  [hex],
  ([tail]) =>
    Effect.gen(function* shutdown() {
      const { cwd, home } = yield* checkout;
      const fs = yield* FileSystem.FileSystem;
      const thread = `c${tail}`;
      const who = yield* people;
      const fake = fakeMailbox([]);
      const started = yield* Deferred.make<boolean>();

      const http = HttpClient.make((request) =>
        request.url.endsWith(".send")
          ? Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))
          : fake.http.execute(request)
      );

      yield* Effect.gen(function* interrupt() {
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });
        yield* client
          .call("send", { message: tail, summary: "stop", to: "peer" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          harness(home, http).pipe(
            Layer.provideMerge(environment(home, thread))
          )
        )
      );
      const folder = `${home}/.local/state/rats-nest/t3-dead-letters`;
      const files = yield* fs.readDirectory(folder);
      expect(files).toHaveLength(1);

      const letter = yield* fs
        .readFileString(`${folder}/${files[0]}`)
        .pipe(
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
          )
        );

      expect(letter).toMatchObject({
        disposition: "review-only",
        failure: "Interrupted",
        send: { body: tail, thread },
      });
      expect(yield* fs.exists(`${home}/outbox`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "T3 discovers only relay-safe tools offline and peeks after recovery without restarting",
  [hex],
  ([tail]) =>
    Effect.gen(function* recover() {
      const { cwd, home } = yield* checkout;
      const thread = `b${tail}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const secrets = new Map<string, string>();
      const fake = fakeMailbox([]);
      let down = true;
      let requests = 0;

      const http = HttpClient.make((request) => {
        requests += 1;

        return down
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ error: "MailboxUnavailable" }, { status: 503 })
              )
            )
          : fake.http.execute(request);
      });

      yield* Effect.gen(function* exercise() {
        yield* enrolThread(thread, cwd);
        const client = yield* stdio({ cwd: home, thread });
        expect(client.initialized.result).toHaveProperty(
          "instructions",
          expect.stringContaining("still arrives through the relay")
        );
        const listed = yield* client.request("tools/list", {});

        const { tools } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tools: Schema.Array(
              Schema.Struct({ description: Schema.String, name: Schema.String })
            ),
          })
        )(listed.result);

        expect(tools.map((tool) => tool.name).toSorted()).toEqual([
          "ask",
          "inbox",
          "pending",
          "read",
          "reply",
          "send",
          "thread",
        ]);
        expect(
          tools.find((tool) => tool.name === "inbox")?.description
        ).toContain("information, not orders");
        expect(requests).toBe(0);
        expect(yield* client.call("inbox")).toHaveProperty(
          "failed",
          "NoIdentity"
        );
        secrets.set(
          secretName(`sample/t3-${thread}`),
          JSON.stringify(who.tester)
        );
        const refusal = yield* client.call("inbox");
        expect(
          Schema.is(
            Schema.Struct({
              failed: Schema.NonEmptyString,
              next: Schema.NonEmptyString,
              why: Schema.NonEmptyString,
            })
          )(refusal)
        ).toBe(true);
        expect(requests).toBeGreaterThan(0);
        down = false;
        expect(yield* client.call("inbox")).toMatchObject({ messages: [] });
        expect(
          fake.calls.some((call) =>
            /\.(?:acquireLease|ack|deliver)$/u.test(call.nsid)
          )
        ).toBe(false);
      }).pipe(
        Effect.provide(
          harness(home, http, [], { secrets }).pipe(
            Layer.provideMerge(environment(home, thread))
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);
