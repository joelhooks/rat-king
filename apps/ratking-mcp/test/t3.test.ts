import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { dismissAsk, localPending } from "@rat-king/ratking-client/local-asks";
import { secretName } from "@rat-king/ratking-client/name";
import type { Peeked, ReadPageOptions } from "@rat-king/ratking-client/ratking";
import { SecretKind } from "@rat-king/ratking-client/secret-guard";
import { recordSent } from "@rat-king/ratking-client/sent";
import { enrolThread } from "@rat-king/ratking-client/t3-enrollment";
import { servingFolder } from "@rat-king/ratking-client/t3-serving";
import {
  Arbitrary,
  Clock,
  ConfigProvider,
  Console,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import {
  ownIdentity,
  PayloadJson,
  prepare,
  tid,
} from "../../../packages/mailbox-client/src/index.ts";
import {
  runAction,
  ToolParams,
} from "../../../packages/pi-ratking/src/tool.ts";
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
import type { Mail } from "../../ratking-cli/test/fixture.ts";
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
        const id = settled.event.envelope.aad.messageId;
        expect(yield* client.call("pending")).toMatchObject({
          omitted: 0,
          pending: [{ id: replyTo }, { id }],
        });
        expect(
          yield* client.call("dismiss", { id: id.slice(0, 8) })
        ).toHaveProperty("failed");
        expect(yield* client.call("dismiss", { id })).toEqual({
          dismissed: id,
        });
        expect(yield* client.call("dismiss", { id })).toHaveProperty("failed");
        expect(yield* client.call("pending")).toMatchObject({
          pending: [{ id: replyTo }],
        });
        expect(fake.sends).toHaveLength(0);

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
        expect(yield* client.call("pending")).toHaveProperty(
          "pending.0.notice",
          "may have been answered"
        );
        expect(
          yield* client.call("send", {
            message: "fresh",
            summary: "fresh",
            to: "peer",
          })
        ).toHaveProperty("delivered");
        expect(fake.sends).toHaveLength(count + 1);
        expect(
          yield* client.call("reply", {
            message: "separate update after checking the mailbox",
            quiet: true,
            replyTo,
            summary: "new update",
          })
        ).toMatchObject({
          delivered: { recipients: [{ level: "quiet" }] },
          hint: "Sent quietly. If this answers their ask, it won't wake them; send again without quiet if they need it now.",
        });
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
  "a refused quiet answer leaves the wake available, but local dismissal does not",
  [hex],
  ([tail]) =>
    Effect.gen(function* retry() {
      const { cwd, home } = yield* checkout;
      const thread = `a${tail}`;
      const name = `sample/t3-${thread}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const questions = yield* Effect.forEach([1, 2, 3], (seq) =>
        mail(who, seq, "acked", {
          body: "question",
          cc: [],
          kind: "ask",
          to: name,
        })
      );

      const [first = "", second = "", third = ""] = questions.map(
        (item) => item.event.envelope.aad.messageId
      );

      const refused = new Set([who.peer.did]);

      const fake = fakeMailbox(questions, undefined, undefined, {
        unregisteredAtAdmission: refused,
      });

      const secrets = new Map([[secretName(name), JSON.stringify(who.tester)]]);
      yield* Effect.gen(function* exercise() {
        yield* enrolThread(thread, cwd);
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });
        yield* client.call("inbox");

        const reply = (replyTo: string) =>
          client.call("reply", {
            message: "answer",
            quiet: true,
            replyTo,
            summary: "answer",
          });

        expect(yield* reply(first)).toHaveProperty("failed");
        expect(fake.sends).toHaveLength(0);
        refused.clear();
        expect(yield* reply(first)).toMatchObject({
          delivered: { recipients: [{ level: "wake" }] },
          hint: "Sent normally: it answers their open ask.",
        });
        expect(yield* client.call("dismiss", { id: second })).toEqual({
          dismissed: second,
        });
        const later = yield* reply(second);
        expect(later).toMatchObject({
          delivered: { recipients: [{ level: "quiet" }] },
        });
        expect(later).not.toHaveProperty("hint");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${home}/dismissed/sample.t3-${thread}.json`,
          "["
        );
        expect(yield* reply(third)).toMatchObject({
          delivered: { recipients: [{ level: "quiet" }] },
          hint: "Sent quietly. If this answers their ask, it won't wake them; send again without quiet if they need it now.",
        });
      }).pipe(
        Effect.provide(
          harness(home, fake.http, [], { secrets }).pipe(
            Layer.provideMerge(environment(home, thread))
          )
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "pending reads only the recent end of 23,000 messages and reports unverified senders, unreadable mail and older history",
  [Schema.Int.check(Schema.isBetween({ maximum: 13, minimum: 1 }))],
  ([days]) =>
    Effect.gen(function* horizon() {
      const { home } = yield* checkout;
      const now = yield* Clock.currentTimeMillis;
      const day = 86_400_000;

      const incoming = (age: number, cc: boolean) => ({
        encrypted: false,
        received: {
          body: "ask",
          cc,
          did: "did:web:peer.agents.example.invalid",
          from: "peer",
          id: tid(now - age * day, 0),
          kind: "ask" as const,
          label: Option.none<string>(),
          replyTo: Option.none<string>(),
          summary: Option.none<string>(),
          to: "tester",
          verified: true,
        },
        redelivered: false,
        seq: age,
        state: "acked",
      });

      const recent = incoming(days, false);

      const pages: number[] = [];

      const owner = { did: "did:web:tester.example.invalid", name: "tester" };

      const inbox = {
        readPage: (options: ReadPageOptions) => {
          const end =
            options.scope === "history" ? (options.beforeSeq ?? 23_001) : 0;

          pages.push(end);

          const messages: Peeked[] = Array.from({ length: 100 }, (_, index) => {
            const seq = end - index - 1;

            return { ...incoming(seq > 22_800 ? 0 : days + 14, true), seq };
          });

          if (end === 23_001) {
            messages[1] = { ...incoming(days + 14, false), seq: 22_999 };
            messages[2] = {
              ...incoming(0, false),
              invalidSignature: true,
              seq: 22_998,
            };
          }

          if (end === 22_901) {
            messages[0] = {
              ...recent,
              received: { ...recent.received, verified: false },
            };
          }

          return Effect.succeed({
            messages,
            ...(end > 101 ? { nextBeforeSeq: end - 100 } : undefined),
            unreadable:
              end === 22_901
                ? [
                    {
                      id: tid(now, 2),
                      reason: "invalid",
                      senderDid: "unknown",
                      seq: 23_000,
                    },
                  ]
                : [],
          });
        },
      };

      const oldId = tid(now - 20 * day, 0);

      const peer = {
        did: recent.received.did,
        id: oldId,
        summary: "old",
        to: "peer",
      };

      const client = {
        pending: Effect.succeed([
          {
            answered: false,
            ask: true,
            did: peer.did,
            from: "peer",
            id: oldId,
            outbound: {
              ...peer,
              sentAt: now - 20 * day,
              state: "pending" as const,
            },
            preview: "old",
          },
        ]),
      };

      const wiring = harness(home, fakeMailbox([]).http);

      yield* recordSent({
        body: "prior reply",
        from: owner.name,
        id: tid(now, 8),
        replyTo: recent.received.id,
        seq: 1,
        summary: "prior reply",
        thread: recent.received.id,
        to: "peer",
      }).pipe(Effect.provide(wiring));

      const result = yield* localPending(owner, inbox, client).pipe(
        Effect.provide(wiring)
      );

      expect(pages).toEqual([23_001, 22_901, 22_801]);
      expect(result).toMatchObject({
        omitted: 1,
        pending: [{ id: recent.received.id, notice: "sender not verified" }],
        unreadable: 2,
      });
      expect(result.notices.join(" ")).toContain("Older inbound");
      expect(
        yield* dismissAsk(owner, inbox, client, [recent.received.id]).pipe(
          Effect.provide(wiring)
        )
      ).toHaveProperty("dismissed", recent.received.id);
      expect(
        (yield* localPending(owner, inbox, client).pipe(Effect.provide(wiring)))
          .pending
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "CLI and MCP agree on acknowledged asks, local dismissal, file recovery and confirmed replies across doors",
  [hex],
  ([tail]) =>
    Effect.gen(function* sharedPending() {
      const { cwd, home } = yield* checkout;
      const fs = yield* FileSystem.FileSystem;
      const thread = `a${tail}`;
      const name = `sample/t3-${thread}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const mails = yield* Effect.forEach([1, 2, 3], (seq) =>
        mail(who, seq, "acked", {
          body: `ask ${seq}`,
          cc: [],
          kind: seq === 3 ? "message" : "ask",
          to: name,
        })
      );

      const ids = mails.map((item) => item.event.envelope.aad.messageId);
      const first = ids[0] ?? "";
      const second = ids[1] ?? "";
      const fake = fakeMailbox(mails);
      const secrets = new Map([[secretName(name), JSON.stringify(who.tester)]]);

      const wiring = () =>
        harness(home, fake.http, [], { secrets }).pipe(
          Layer.provideMerge(environment(home, thread))
        );

      const cli = Effect.fn("T3.cli")(function* cli(args: readonly string[]) {
        const capture = captured();
        yield* runRatking([...args, "--json"]).pipe(
          Effect.provideService(Console.Console, capture.console),
          Effect.provideService(Cwd, cwd),
          Effect.provideService(Wiring, Layer.fresh(wiring()))
        );

        return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          capture.stdout.join("\n")
        );
      });

      yield* Effect.gen(function* exercise() {
        yield* enrolThread(thread, cwd);
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });

        const check = Effect.fn("T3.checkPending")(function* checkPending(
          expected: readonly string[]
        ) {
          const rows = expected.map((id) => ({ id }));
          expect(yield* client.call("pending")).toMatchObject({
            omitted: 0,
            pending: rows,
          });
          expect(yield* cli(["pending"])).toMatchObject({
            asks: rows,
            omitted: 0,
          });
        });

        yield* recordSent({
          body: "other conversation",
          from: name,
          id: tid(yield* Clock.currentTimeMillis, 9),
          replyTo: first,
          seq: 1,
          summary: "other conversation",
          thread: first,
          to: "other",
        });
        yield* check([first, second]);
        expect(
          yield* client.call("dismiss", { id: ids[2] ?? "" })
        ).toHaveProperty("failed");
        expect(yield* cli(["dismiss", first])).toHaveProperty(
          "dismissed",
          first
        );
        yield* check([second]);
        const file = `${home}/dismissed/sample.t3-${thread}.json`;
        expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o600);
        const saved = yield* fs.readFileString(file);

        for (const identity of [who.tester.did, who.peer.did]) {
          yield* fs.writeFileString(
            file,
            saved.replace(identity, "did:web:unrelated.example.invalid")
          );
          yield* check([first, second]);
        }

        yield* fs.writeFileString(file, "[");
        yield* check([first, second]);
        expect(yield* client.call("dismiss", { id: second })).toHaveProperty(
          "dismissed",
          second
        );
        yield* check([first]);
        yield* fs.remove(file);
        yield* check([first, second]);
        expect(
          yield* client.call("dismiss", { id: [first, ids[2] ?? ""] })
        ).toHaveProperty("failed");
        yield* check([first, second]);
        expect(yield* cli(["dismiss", first, second])).toHaveProperty(
          "dismissed",
          [first, second]
        );
        yield* check([]);
        yield* fs.remove(file);
        expect(
          yield* client.call("dismiss", { id: [first, second] })
        ).toHaveProperty("dismissed", [first, second]);
        yield* check([]);
        yield* fs.remove(file);
        expect(
          yield* client.call("reply", {
            message: secretOf("github-token", 17),
            replyTo: first,
            summary: "blocked",
          })
        ).toHaveProperty("failed", "SecretInMessage");
        expect(yield* cli(["pending"])).toMatchObject({
          asks: [{ notice: null }, { notice: null }],
        });
        expect(fake.sends).toHaveLength(0);
        expect(
          yield* cli([
            "reply",
            first,
            "--quiet",
            "--body",
            "done",
            "--summary",
            "done",
          ])
        ).toMatchObject({
          delivered: { recipients: [{ level: "wake" }] },
          hint: "Sent normally: it answers their open ask.",
        });
        yield* check([second]);

        const folder = yield* servingFolder(
          `${home}/.local/state/ratking-t3-relay`
        );

        yield* folder.seat(name, thread).refresh;

        const sent = yield* client.call("reply", {
          message: "ok",
          quiet: true,
          replyTo: second,
          summary: "ok",
        });

        expect(sent).toMatchObject({
          delivered: { recipients: [{ level: "wake" }] },
          hint: "Sent normally: it answers their open ask.",
        });
        expect(sent).not.toHaveProperty("instruction");
        yield* check([]);
        yield* fs.remove(file);
        yield* check([]);
        yield* fs.remove(`${home}/sent/sample.t3-${thread}.jsonl`);
        yield* check([first, second]);

        const params = yield* Schema.decodeUnknownEffect(ToolParams)({
          action: "reply",
          message: "from Pi",
          replyTo: first,
          summary: "answer",
        });

        expect(
          yield* runAction("ratking", "10 minutes", params)
        ).toHaveProperty("isError", false);
        yield* check([second]);
        expect(fake.sends).toHaveLength(3);
        expect(
          yield* client.call("reply", {
            message: "again",
            quiet: true,
            replyTo: first,
            summary: "again",
          })
        ).toMatchObject({
          delivered: { recipients: [{ level: "quiet" }] },
          hint: "Their ask already had an answer, so this won't wake them. Send it without quiet if they need it now.",
        });
        yield* cli(["dismiss", second]);
        expect(
          yield* client.call("reply", {
            message: "later",
            quiet: true,
            replyTo: second,
            summary: "later",
          })
        ).toMatchObject({ delivered: { recipients: [{ level: "quiet" }] } });
        expect(
          fake.calls.some((call) =>
            /\.(?:acquireLease|ack|deliver)$/u.test(call.nsid)
          )
        ).toBe(false);
      }).pipe(Effect.provide(wiring()));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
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

        const first = yield* ask("first");
        expect(first).toHaveProperty("delivered");
        expect(first).not.toHaveProperty("instruction");

        const folder = yield* servingFolder(
          `${home}/.local/state/ratking-t3-relay`
        );

        const seat = folder.seat(`sample/t3-${thread}`, thread);
        yield* seat.refresh;

        const line =
          "A normal reply starts a new turn here. When nothing else is left to do, end your turn; don't wait or poll.";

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
        expect(capture.stdout.join("")).toContain(line);
        expect(yield* ask("third")).toHaveProperty("instruction", line);
        const human = captured();
        yield* runRatking([
          "ask",
          "--to",
          "peer",
          "--body",
          "fourth",
          "--summary",
          "fourth",
        ]).pipe(
          Effect.provideService(Console.Console, human.console),
          Effect.provideService(Cwd, cwd),
          Effect.provideService(Wiring, Layer.fresh(wiring()))
        );
        expect(human.stdout.join("")).toContain(line);
        expect(fake.sends).toHaveLength(4);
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
  "pending reconciles the relay's acknowledged answer without closing an ask-back, a copy or an unread answer",
  [hex],
  ([tail]) =>
    Effect.gen(function* pendingAfterRelay() {
      const { cwd, home } = yield* checkout;
      const thread = `e${tail}`;
      const name = `sample/t3-${thread}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const mails: Mail[] = [];
      const fake = fakeMailbox(mails);
      const secrets = new Map([[secretName(name), JSON.stringify(who.tester)]]);

      const wiring = harness(home, fake.http, [], { secrets }).pipe(
        Layer.provideMerge(environment(home, thread))
      );

      yield* Effect.gen(function* exercise() {
        yield* enrolThread(thread, cwd);
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });

        for (const message of ["colour", "other"]) {
          expect(
            yield* client.call("ask", { message, summary: message, to: "peer" })
          ).toHaveProperty("delivered");
        }

        const [first, second] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.String, Schema.String])
        )(fake.sends.map((item) => item.aad.messageId));

        yield* (yield* Directory).record("other", who.otherDocument);
        mails.push(
          yield* mail(who, 1, "acked", {
            body: "which?",
            cc: [],
            kind: "ask",
            replyTo: second,
            to: name,
          }),
          yield* mail(who, 2, "acked", {
            body: "copy",
            cc: [name],
            kind: "message",
            replyTo: second,
            to: "other",
          }),
          yield* mail({ ...who, peer: who.other }, 3, "acked", {
            body: "someone else",
            cc: [],
            from: "other",
            kind: "reply",
            replyTo: second,
            to: name,
          }),
          yield* mail(who, 4, "delivered", {
            body: "not read yet",
            cc: [],
            kind: "reply",
            replyTo: second,
            to: name,
          }),
          yield* mail(who, 5, "acked", {
            body: "wrong name",
            cc: [],
            from: "other",
            kind: "reply",
            replyTo: second,
            to: name,
          }),
          yield* mail(who, 6, "acked", {
            body: "blue",
            cc: [],
            kind: "message",
            replyTo: first,
            to: name,
          })
        );

        const id = mails.at(-1)?.event.envelope.aad.messageId ?? "";

        expect(yield* client.call("read", { id })).toMatchObject({
          message: { replyTo: first, verified: true },
        });
        expect(yield* client.call("pending")).toMatchObject({
          pending: [
            { id: mails[0]?.event.envelope.aad.messageId },
            { id: second },
          ],
        });
      }).pipe(Effect.provide(wiring));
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
      const name = `sample/t3-${thread}`;

      const who = yield* peopleFor(
        `did:web:sample.t3-${thread}.agents.example.invalid`
      );

      const incoming = yield* mail(who, 1, "acked", {
        body: "question",
        cc: [],
        kind: "ask",
        to: name,
      });

      const replyTo = incoming.event.envelope.aad.messageId;
      const secrets = new Map([[secretName(name), JSON.stringify(who.tester)]]);
      const fake = fakeMailbox([incoming]);
      const started = yield* Deferred.make<boolean>();

      const http = HttpClient.make((request) =>
        request.url.endsWith(".send")
          ? Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))
          : fake.http.execute(request)
      );

      const wiring = harness(home, http, [], { secrets }).pipe(
        Layer.provideMerge(environment(home, thread))
      );

      yield* Effect.gen(function* interrupt() {
        yield* enrolThread(thread, cwd);
        yield* (yield* Directory).record("peer", who.peerDocument);
        const client = yield* stdio({ cwd, thread });
        yield* client
          .call("reply", { message: tail, replyTo, summary: "stop" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
      }).pipe(Effect.scoped, Effect.provide(wiring));
      yield* Effect.gen(function* reopen() {
        const client = yield* stdio({ cwd, thread });
        expect(yield* client.call("pending")).toMatchObject({
          pending: [{ id: replyTo, notice: "may have been answered" }],
        });
      }).pipe(Effect.provide(Layer.fresh(wiring)));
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
          "dismiss",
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
