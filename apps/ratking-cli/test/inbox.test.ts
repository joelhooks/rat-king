import { createConnection, createServer } from "node:net";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import { Directory } from "@rat-king/ratking-client/directory";
import {
  AskFailed,
  Inbox,
  NotDelivered,
  RatKing,
} from "@rat-king/ratking-client/ratking";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import {
  Clock,
  Console,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { tid } from "../../../packages/mailbox-client/src/tid.ts";
import { runAction } from "../../../packages/pi-ratking/src/tool.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { attentionMessage } from "../src/attention.ts";
import { faulted } from "../src/faults.ts";
import { HoldWriter, writeHeld } from "../src/held-output.ts";
import { locateRead, locateReply } from "../src/inbox.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import {
  captured,
  captureHeld,
  fakeMailbox,
  LEASE_ID,
  mail,
  people,
  seeded,
  socketLayer,
} from "./fixture.ts";

const heldBody = (seq: number) =>
  `message ${seq}\n${"body ".repeat(820)}end ${seq}`;

const State = Schema.Literals(["accepted", "delivered", "acked", "expired"]);

const Document = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({ tag: Schema.String, why: Schema.String })
  ),
  held: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
  messages: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String }))
  ),
  ok: Schema.Boolean,
});

const ReadDocument = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.JsonObject,
    warning: Schema.optionalKey(Schema.String),
  })
);

const WRITES = [
  ".acquireLease",
  ".renewLease",
  ".releaseLease",
  ".deliver",
  ".ack",
  ".send",
];

const writes = (calls: readonly { readonly nsid: string }[]) =>
  calls.filter((call) => WRITES.some((write) => call.nsid.endsWith(write)));

it.live(
  "read preserves its JSON contract and falls back when ack was not confirmed; delegated and settled holds succeed",
  () =>
    Effect.forEach(
      ["corrupt", "refused", "expired", "delegated", "settled"] as const,
      (mode) =>
        Effect.gen(function* readAfterFailure() {
          const fs = yield* FileSystem.FileSystem;
          const state = yield* fs.makeTempDirectoryScoped();
          const who = yield* people;

          const original = yield* mail(who, 1, "accepted", {
            body: "recoverable from server",
          });

          const entry =
            mode === "delegated"
              ? {
                  ...original,
                  event: {
                    ...original.event,
                    receipt: {
                      ...original.event.receipt,
                      delegatedTo: who.peer.did,
                    },
                  },
                }
              : original;

          const id = entry.event.receipt.message.messageId;
          const fake = fakeMailbox([entry]);

          const http = HttpClient.make((request) => {
            if (!new URL(request.url).pathname.endsWith(".ack")) {
              return fake.http.execute(request);
            }

            const response =
              mode === "expired"
                ? Response.json({
                    receipt: { ...entry.event.receipt, state: "expired" },
                  })
                : Response.json(
                    mode === "settled"
                      ? {
                          error: "InvalidTransition",
                          message: "Message already settled",
                        }
                      : { error: "LeaseMismatch", message: "Lease changed" },
                    { status: 409 }
                  );

            return Effect.succeed(
              HttpClientResponse.fromWeb(request, response)
            );
          });

          const wiring = harness(state, http, [], {
            secrets: seeded(who),
          }).pipe(Layer.provideMerge(socketLayer));

          yield* Directory.use((directory) =>
            directory.record("peer", who.peerDocument)
          ).pipe(Effect.provide(wiring));

          if (mode === "corrupt") {
            yield* fs.makeDirectory(`${state}/received-mail`, {
              recursive: true,
            });
            yield* fs.writeFileString(
              `${state}/received-mail/tester.json`,
              "{"
            );
          } else {
            const held = yield* Effect.gen(function* tryHold() {
              const inbox = yield* Inbox;
              yield* inbox.attach("tester");

              return yield* inbox.hold((_entry, ack) => ack, {
                session: "tester-cli",
              });
            }).pipe(Effect.provide(wiring), Effect.result);

            expect(held._tag).toBe(
              mode === "delegated" || mode === "settled" ? "Success" : "Failure"
            );
          }

          const out = captured();

          const beforeRead = fake.calls.length;

          yield* runRatking(["read", id, "--as", "tester", "--json"]).pipe(
            Effect.provideService(Console.Console, out.console),
            Effect.provideService(Wiring, wiring)
          );

          const document = yield* Schema.decodeEffect(ReadDocument)(
            out.stdout.join("\n")
          );

          expect(document.message).toEqual({
            body: "recoverable from server",
            carbonCopy: false,
            cc: [],
            did: who.peer.did,
            encrypted: false,
            from: "peer",
            id,
            kind: "message",
            label: null,
            redelivered: mode !== "corrupt",
            replyTo: null,
            seq: 1,
            state: mode === "corrupt" ? "accepted" : "delivered",
            summary: null,
            thread: id,
            to: "tester",
            verified: true,
          });
          expect(
            document.warning?.includes("local received mail journal") ?? false
          ).toBe(mode === "corrupt");

          if (mode === "corrupt") {
            expect(
              fake.calls.slice(beforeRead).map(({ nsid }) => nsid)
            ).toEqual([Page.Method.nsid]);
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      { discard: true }
    ),
  { timeout: 30_000 }
);

it.live.prop(
  "the CLI projects the Pi's staged plaintext with receipt metadata and refreshes unacked custody",
  [Schema.Literals(["acked", "expired"])],
  ([outcome]) =>
    Effect.gen(function* piReadback() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const body = "x".repeat(4100);

      const entry = yield* mail(who, 1, "accepted", {
        body,
        cc: ["tester"],
        to: "other",
      });

      const id = entry.event.receipt.message.messageId;
      const fake = fakeMailbox([entry]);

      const wiring = harness(state, fake.http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* fs.makeDirectory(`${state}/cursors`, { recursive: true });
      yield* fs.writeFileString(
        `${state}/cursors/tester.json`,
        JSON.stringify({ afterSeq: 0 })
      );

      const read = (receipt: "delivered" | "acked" | "expired") =>
        Effect.gen(function* readTheJournal() {
          const cli = captured();
          yield* runRatking(["read", id, "--as", "tester", "--json"]).pipe(
            Effect.provideService(Console.Console, cli.console),
            Effect.provideService(Wiring, wiring)
          );

          const doc = yield* Schema.decodeEffect(ReadDocument)(
            cli.stdout.join("\n")
          );

          expect(doc.message).toEqual({
            ...(receipt === "expired" ? { ackOutcome: "expired" } : undefined),
            body,
            carbonCopy: true,
            cc: ["tester"],
            did: who.peer.did,
            encrypted: false,
            from: "peer",
            id,
            kind: "message",
            label: null,
            redelivered: receipt === "delivered",
            replyTo: null,
            seq: 1,
            state: receipt,
            summary: null,
            thread: id,
            to: "other",
            verified: true,
          });
        });

      yield* Effect.gen(function* piReader() {
        const king = yield* RatKing;
        const shown = yield* Deferred.make<Effect.Effect<void>>();
        yield* Directory.use((directory) =>
          directory.record("peer", who.peerDocument)
        );
        yield* king.run(
          {
            alive: () => true,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session: "tester-pi",
          },
          (inbound, _settled, ack, canRead) =>
            Effect.sync(() => {
              expect(inbound.id).toBe(id);
              expect(canRead?.()).toBe(true);
            }).pipe(
              Effect.andThen(
                Deferred.succeed(
                  shown,
                  ack ?? Effect.die("Missing display acknowledgment")
                )
              ),
              Effect.asVoid
            )
        );

        const ack = yield* Deferred.await(shown).pipe(
          Effect.timeout("5 seconds")
        );

        yield* read("delivered");
        const pi = yield* runAction("ratking", 1, { action: "read", id });
        expect(pi.text).toContain(body);

        if (outcome === "expired") {
          entry.state = "expired";
        }

        yield* ack;
        yield* read(outcome);
      }).pipe(Effect.provide(wiring));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, timeout: 30_000 }
);

const exitCode = Effect.sync(() => {
  const { exitCode: code } = process;
  process.exitCode = undefined;

  return code;
});

const fillerId = (seq: number) => tid(1_600_000_000_000 + seq, 0);

it.live(
  "an open record shown by inbox --hold can be read again, without a warning, when the mailbox no longer has it",
  () =>
    Effect.gen(function* recordReadback() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const record = { $type: "com.example.note", text: "kept" };

      const entry = yield* mail(
        who,
        1,
        "accepted",
        { body: "unused" },
        { record: JSON.stringify(record) }
      );

      const id = entry.event.receipt.message.messageId;

      const wired = (entries: readonly (typeof entry)[]) =>
        harness(state, fakeMailbox([...entries]).http, [], {
          secrets: seeded(who),
        }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wired([])));

      const run = (
        args: readonly string[],
        wiring: ReturnType<typeof wired>
      ) => {
        const out = captured();

        return runRatking([...args, "--as", "tester", "--json"]).pipe(
          Effect.provideService(Console.Console, out.console),
          Effect.provideService(Wiring, wiring),
          Effect.map(() => out.stdout.join("\n"))
        );
      };

      yield* run(["inbox", "--hold"], wired([entry]));
      expect(entry.state).toBe("acked");

      const document = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            message: Schema.JsonObject,
            warning: Schema.optionalKey(Schema.String),
          })
        )
      )(yield* run(["read", id], wired([])));

      expect(document.warning).toBeUndefined();
      expect(document.message).toMatchObject({
        id,
        kind: "record",
        record,
        state: "acked",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a stalled first hold write releases the lease at the caller deadline",
  () =>
    Effect.gen(function* stalledHold() {
      yield* TestClock.setTime(Date.UTC(2026, 11, 24));
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const letter = yield* mail(who, 1, "accepted", { body: "still waiting" });
      const fake = fakeMailbox([letter]);

      const wiring = harness(state, fake.http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));
      const stalled = yield* Deferred.make<null>();
      const out = captured();
      let output = "";

      const run = yield* runRatking([
        "inbox",
        "--as",
        "tester",
        "--hold",
        "--json",
      ]).pipe(
        Effect.provideService(HoldWriter, (text) =>
          Effect.suspend(() => {
            const first = output === "";
            output += text;

            return first
              ? Deferred.succeed(stalled, null).pipe(
                  Effect.andThen(Effect.never)
                )
              : Effect.void;
          })
        ),
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring),
        Effect.forkChild
      );

      yield* Deferred.await(stalled);
      expect(fake.lease()).toBeDefined();
      yield* TestClock.adjust("90 seconds");
      yield* Fiber.join(run);
      expect(Number(yield* exitCode)).toBeGreaterThan(0);
      expect(letter.state).toBe("delivered");
      expect(fake.lease()).toBeUndefined();
      expect(
        yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ acknowledged: Schema.Number, ok: Schema.Boolean })
          )
        )(output)
      ).toEqual({ acknowledged: 0, ok: false });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

const closingPipe = (path: string, second: string) =>
  Effect.gen(function* connectPipe() {
    let read = "";
    yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const listener = createServer((peer) => {
          peer.setEncoding("utf-8");
          peer.on("data", (chunk: string) => {
            read += chunk;

            if (read.includes(second)) {
              peer.end();
            }
          });
        });

        listener.listen(path, () => {
          resume(Effect.succeed(listener));
        });
      }),
      (listener) =>
        Effect.sync(() => {
          listener.close();
        })
    );

    const pipe = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createConnection>>((resume) => {
        const socket = createConnection(path);
        socket.once("connect", () => {
          resume(Effect.succeed(socket));
        });
      }),
      (socket) =>
        Effect.sync(() => {
          socket.destroy();
        })
    );

    const closed = Effect.callback<null>((resume) => {
      if (pipe.closed) {
        resume(Effect.succeed(null));
      } else {
        pipe.once("close", () => {
          resume(Effect.succeed(null));
        });
      }
    });

    return { closed, pipe, read: () => read };
  });

it.live.each([
  "closed pipe",
  "failed ack",
  "first write timeout",
  "overflow",
] as const)(
  "a JSON hold writes each late letter before its ack, including on %s",
  (mode) =>
    Effect.gen(function* jsonHold() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const count = mode === "overflow" ? 23 : 4;
      const ids = Array.from({ length: count }, (_, n) => fillerId(n + 1));

      const letters = yield* Effect.forEach(ids.entries(), ([n, id]) =>
        mail(who, n + 1, "accepted", { body: `letter ${n}` }, { id })
      );

      const fake = fakeMailbox(letters);
      const out = captured();

      const pipe =
        mode === "closed pipe"
          ? yield* closingPipe(`${state}/out`, fillerId(2))
          : undefined;

      let output = "";
      let attempts = 0;

      const http = HttpClient.make((request) => {
        if (new URL(request.url).pathname.endsWith(".ack")) {
          attempts += 1;
          expect(output).toContain(fillerId(attempts));
          expect(output).toContain("⏳ Late:");
          expect(output).not.toContain('"ok":');

          if (attempts === 2) {
            if (mode === "failed ack") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ error: "LeaseMismatch" }, { status: 409 })
                )
              );
            }

            if (pipe !== undefined) {
              return pipe.closed.pipe(
                Effect.andThen(fake.http.execute(request))
              );
            }
          }
        }

        return fake.http.execute(request);
      });

      const wiring = harness(state, http, [], { secrets: seeded(who) }).pipe(
        Layer.provideMerge(socketLayer)
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));
      yield* fs.makeDirectory(`${state}/cursors`, { recursive: true });
      yield* fs.writeFileString(
        `${state}/cursors/tester.json`,
        JSON.stringify({ afterSeq: count })
      );
      yield* runRatking(["inbox", "--as", "tester", "--hold", "--json"]).pipe(
        Effect.provideService(HoldWriter, (text) =>
          Effect.gen(function* write() {
            if (pipe !== undefined) {
              yield* writeHeld(pipe.pipe, text);
            }

            output += text;

            if (
              mode === "first write timeout" &&
              text.startsWith('{"held":[')
            ) {
              yield* Effect.sleep("1 second").pipe(
                Effect.timeout("1 millis"),
                Effect.mapError(
                  () =>
                    new NotDelivered({
                      code: "Uncertain",
                      reason: "Caller deadline exceeded",
                    })
                )
              );
            }
          })
        ),
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );
      const code = yield* exitCode;
      expect(fake.lease()).toBeUndefined();
      expect(
        letters
          .filter((entry) => entry.state === "acked")
          .map((entry) => entry.event.receipt.message.messageId)
      ).toEqual(
        ids.slice(
          0,
          mode === "overflow" ? 20 : attempts - Number(mode === "failed ack")
        )
      );

      if (pipe === undefined) {
        const success = mode === "overflow";
        expect(output.split("\n")).toHaveLength(2);
        expect(output.endsWith(`"ok":${success}}\n`)).toBe(true);

        const doc = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              acknowledged: Schema.Number,
              held: Schema.Array(
                Schema.Struct({ id: Schema.String, late: Schema.String })
              ),
              ok: Schema.Boolean,
              remaining: Schema.optionalKey(Schema.Number),
            })
          )
        )(output);

        const timedOut = mode === "first write timeout";
        expect(doc.acknowledged).toBe(success ? 20 : Number(!timedOut));
        expect(doc.held.map((item) => item.id)).toEqual(
          ids.slice(0, success ? 20 : 2 - Number(timedOut))
        );

        if (success) {
          expect(doc.remaining).toBe(3);
          expect(code ?? 0).toBe(0);
          expect(letters.slice(20).map((entry) => entry.state)).toEqual([
            "accepted",
            "accepted",
            "accepted",
          ]);
        } else {
          expect(Number(code)).toBeGreaterThan(0);
        }
      } else {
        expect(attempts).toBe(2);
        expect(pipe.read()).toContain(fillerId(2));
        expect(pipe.read()).not.toContain('"ok":');
        expect(Number(code)).toBeGreaterThan(0);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.live.each(["delegated", "unopenable"] as const)(
  "twenty %s letters cannot starve the next hold",
  (reason) =>
    Effect.gen(function* passOver() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const letters = yield* Effect.forEach(
        Array.from({ length: 23 }, (_, i) => i + 1),
        (n) => mail(who, n, "accepted", { body: String(n) })
      );

      const rows = letters.map(({ event, state: status }, n) => ({
        event:
          n >= 20
            ? event
            : {
                ...event,
                ...(reason === "delegated"
                  ? { receipt: { ...event.receipt, delegatedTo: who.peer.did } }
                  : {
                      envelope: {
                        ...event.envelope,
                        ciphertext: Uint8Array.of(1),
                      },
                    }),
              },
        state: status,
      }));

      const fake = fakeMailbox(rows);

      const wiring = harness(state, fake.http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));
      const out = captured();
      yield* runRatking(["inbox", "--as", "tester", "--hold", "--json"]).pipe(
        Effect.provideService(HoldWriter, captureHeld(out)),
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );
      expect(fake.lease()).toBeUndefined();
      expect(rows.map((row) => row.state)).toEqual(
        letters.map((_, n) => (n < 20 ? "accepted" : "acked"))
      );

      const doc = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            acknowledged: Schema.Number,
            held: Schema.Array(Schema.Unknown),
            ok: Schema.Boolean,
            remaining: Schema.Number,
            skipped: Schema.Struct({
              delegated: Schema.Number,
              unopenable: Schema.Number,
            }),
          })
        )
      )(out.stdout.join(""));

      expect(doc.ok).toBe(true);
      expect(doc.skipped[reason]).toBe(20);
      expect(doc.held).toHaveLength(3);
      expect(doc.acknowledged).toBe(3);
      expect(doc.remaining).toBe(0);
      expect((yield* exitCode) ?? 0).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

const mailboxSize = 40_000;

it.live.prop(
  "an exact ID finds either end of a 40,000-message mailbox in one read-only request, including IDs out of admission order",
  [Schema.Int.check(Schema.isBetween({ maximum: 99, minimum: 1 }))],
  ([offset]) =>
    Effect.gen(function* readLargeMailbox() {
      const fs = yield* FileSystem.FileSystem;

      const state = yield* fs.makeTempDirectoryScoped();

      const who = yield* people;

      const first = yield* mail(who, offset, "acked", { body: "oldest page" });

      const last = yield* mail(who, mailboxSize - 100, "acked", {
        body: "newest page",
      });

      const rows = Array.from({ length: mailboxSize }, (_, index) =>
        fillerId(index + 1)
      );

      const recentId = last.event.envelope.aad.messageId;

      const oldestId = first.event.envelope.aad.messageId;

      rows[first.event.seq - 1] = oldestId;

      rows[last.event.seq - 1] = recentId;

      const laterTid = tid((yield* Clock.currentTimeMillis) + 3000, 0);

      rows[last.event.seq - 2] = laterTid;

      expect(recentId < laterTid).toBe(true);

      const missingId = fillerId(mailboxSize + 1);

      rows[mailboxSize / 2] = fillerId(mailboxSize + 2);

      const fake = fakeMailbox([first, last]);

      const calls: { method: string; nsid: string; before: string | null }[] =
        [];

      let exactSupported = true;

      let tampered = false;
      let stuck = false;

      const http = HttpClient.make((request) =>
        Effect.gen(function* mailboxPage() {
          const url = new URL(request.url);

          const nsid = url.pathname.replace("/xrpc/", "");

          const before = url.searchParams.get("beforeSeq");

          calls.push({ before, method: request.method, nsid });

          if (nsid === List.Method.nsid) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                cursor: "unread-next",
                events: [],
                throughSeq: mailboxSize,
              })
            );
          }

          if (nsid !== Page.Method.nsid) {
            return yield* fake.http.execute(request);
          }

          const requested = url.searchParams.get("id");

          const matchedId = exactSupported ? requested : null;

          const end = before === null ? mailboxSize : Number(before) - 1;

          const start = Math.max(0, end - 100);

          const ordinals =
            matchedId === null
              ? rows
                  .slice(start, end)
                  .map((_, index) => start + index + 1)
                  .toReversed()
              : rows.flatMap((id, index) =>
                  id === matchedId ? [index + 1] : []
                );

          const messages = ordinals.map((admissionSeq) => {
            const source = admissionSeq === last.event.seq ? last : first;

            const messageId = rows[admissionSeq - 1];

            return {
              admissionSeq,
              envelope: {
                ...source.event.envelope,
                aad: { ...source.event.envelope.aad, messageId },
                ...(tampered ? { ciphertext: Uint8Array.of(1) } : undefined),
              },
              receipt: {
                ...source.event.receipt,
                message: { ...source.event.receipt.message, messageId },
                seq: admissionSeq,
              },
            };
          });

          const body = yield* Schema.decodeUnknownEffect(
            Schema.toType(Page.Output)
          )({
            events: [],
            latestSeq: mailboxSize,
            ...(matchedId === null ? undefined : { matchedId }),
            ...(matchedId === null && start > 0
              ? { nextBeforeSeq: stuck ? mailboxSize : start + 1 }
              : undefined),
            messages,
          }).pipe(Effect.flatMap(Schema.encodeEffect(Page.Output)));

          return HttpClientResponse.fromWeb(request, Response.json(body));
        }).pipe(Effect.orDie)
      );

      const wiring = harness(state, http, [], { secrets: seeded(who) });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const read = (id: string) =>
        Effect.gen(function* cliRead() {
          const out = captured();

          const start = calls.length;

          yield* runRatking(["read", id, "--as", "tester", "--json"]).pipe(
            Effect.provideService(Console.Console, out.console),
            Effect.provideService(Wiring, wiring)
          );

          return {
            calls: calls.slice(start),
            code: yield* exitCode,
            json: out.stdout.join("\n"),
          };
        });

      for (const source of [first, last]) {
        const id = source.event.envelope.aad.messageId;

        const result = yield* read(id);

        const doc = yield* Schema.decodeEffect(ReadDocument)(result.json);

        expect(doc.message).toMatchObject({
          id,
          seq: source.event.seq,
          state: "acked",
          verified: true,
        });

        expect(result.code).toBeUndefined();

        expect(result.calls).toEqual([
          { before: null, method: "GET", nsid: Page.Method.nsid },
        ]);
      }

      const missing = yield* read(missingId);

      const refused = yield* Schema.decodeEffect(
        Schema.fromJsonString(Document)
      )(missing.json);

      expect(missing.code).toBe(2);

      expect(refused.error?.tag).toBe("NoSuchMessage");

      expect(missing.calls).toHaveLength(1);

      tampered = true;

      const unverified = yield* read(recentId);

      const bad = yield* Schema.decodeEffect(Schema.fromJsonString(Document))(
        unverified.json
      );

      expect(unverified.code).toBe(2);

      expect(bad.error?.tag).toBe("SearchIncomplete");

      expect(bad.error?.why).toContain("could not be verified");

      yield* Effect.gen(function* lookupFailures() {
        const inbox = yield* Inbox;
        yield* inbox.attach("tester");

        const filter = inbox.filterArrival(recentId);
        const attention = attentionMessage(recentId);
        expect((yield* Effect.flip(filter)).reason).toContain(
          "could not be verified"
        );
        expect((yield* Effect.flip(attention)).reason).toContain(
          "could not be verified"
        );

        tampered = false;
        exactSupported = false;
        const start = calls.length;
        expect(Option.getOrUndefined(yield* filter)?.received.id).toBe(
          recentId
        );
        expect(calls.slice(start).map(({ before }) => before)).toEqual([
          null,
          String(mailboxSize - 100 + 1),
        ]);

        stuck = true;
        expect(
          (yield* Effect.flip(inbox.filterArrival(oldestId))).reason
        ).toContain("did not move backwards");
        expect(
          (yield* Effect.flip(attentionMessage(oldestId))).reason
        ).toContain("did not move backwards");
        stuck = false;
      }).pipe(Effect.provide(wiring));

      const older = yield* read(oldestId);

      const stopped = yield* Schema.decodeEffect(
        Schema.fromJsonString(Document)
      )(older.json);

      expect(older.code).toBe(2);

      expect(stopped.error?.tag).toBe("SearchIncomplete");

      expect(stopped.error?.why).toContain("searched 32 pages beforeSeq 36801");

      expect(older.calls).toEqual(
        Array.from({ length: 32 }, (_, index) => ({
          before: index === 0 ? null : String(mailboxSize - index * 100 + 1),
          method: "GET",
          nsid: Page.Method.nsid,
        }))
      );

      const recent = yield* read(recentId);

      expect(
        (yield* Schema.decodeEffect(ReadDocument)(recent.json)).message.id
      ).toBe(recentId);

      expect(recent.calls).toHaveLength(2);

      expect(writes(calls)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 60_000 }
);

it.effect.prop(
  "prefixes search newest-first to prove uniqueness, and refuse a second match on an older page",
  [Schema.Boolean],
  ([duplicate]) =>
    Effect.gen(function* prefixSearch() {
      const [newest, oldest] = [
        tid(1_800_000_000_001, 0),
        tid(1_800_000_000_000, 0),
      ];

      const id = newest.slice(0, 4);

      const who = yield* people;

      const entry = (messageId: string, seq: number): Peeked => ({
        encrypted: false,
        received: {
          body: "verified test mail",
          cc: false,
          did: who.peer.did,
          from: "peer",
          id: messageId,
          kind: "message",
          label: Option.none(),
          replyTo: Option.none(),
          summary: Option.none(),
          thread: messageId,
          to: "tester",
          verified: true,
        },
        redelivered: false,
        seq,
        state: "acked",
      });

      const cursors: (number | undefined)[] = [];

      const layer = Layer.mock(Inbox, {
        readPage: (options) =>
          Effect.sync(() => {
            expect(options.scope).toBe("history");

            const before =
              options.scope === "history" ? options.beforeSeq : undefined;

            cursors.push(before);

            return before === undefined
              ? {
                  messages: [entry(newest, 90)],
                  nextBeforeSeq: 90,
                  throughSeq: 92,
                  unreadable: [],
                }
              : {
                  messages: duplicate ? [entry(oldest, 10)] : [],
                  throughSeq: 92,
                  unreadable: [],
                };
          }),
      });

      const result = yield* locateRead(id).pipe(
        Effect.provide(layer),
        Effect.result
      );

      const attention = yield* attentionMessage(id).pipe(
        Effect.provide(layer),
        Effect.result
      );

      expect(cursors).toEqual([undefined, 90, undefined, 90]);

      if (duplicate) {
        expect(Result.isFailure(attention) && attention.failure).toMatchObject({
          code: "AmbiguousId",
        });
      } else {
        expect(attention).toEqual(result);
      }

      if (duplicate) {
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          code: "AmbiguousId",
        });
      } else {
        expect(result).toEqual(Result.succeed(entry(newest, 90)));
      }
    })
);

it.effect.prop(
  "reply accepts the last allowed page and refuses to guess if more remain",
  [Schema.Boolean],
  ([more]) =>
    Effect.gen(function* replyCap() {
      let pages = 0;

      const error = yield* locateReply("missing").pipe(
        Effect.provide(
          Layer.mock(Inbox, {
            readPage: () =>
              Effect.sync(() => {
                pages += 1;

                return {
                  messages: [],
                  unreadable: [],
                  ...(more || pages < 320
                    ? { nextBeforeSeq: 1000 - pages }
                    : undefined),
                };
              }),
          })
        ),
        Effect.flip
      );

      expect(pages).toBe(320);
      expect(error.code).toBe(more ? "SearchIncomplete" : "NoSuchMessage");
    })
);

it.effect("an unfinished prefix search asks for a full ID", () =>
  Effect.gen(function* cappedSearch() {
    const cursors: number[] = [];

    const error = yield* locateRead("missing").pipe(
      Effect.provide(
        Layer.mock(Inbox, {
          readPage: (options) =>
            Effect.sync(() => {
              const before =
                options.scope === "history" ? (options.beforeSeq ?? 100) : 0;

              cursors.push(before);

              return {
                messages: [],
                nextBeforeSeq: before - 1,
                throughSeq: 100,
                unreadable: [],
              };
            }),
        })
      ),
      Effect.flip
    );

    expect(error).toBeInstanceOf(AskFailed);
    expect(error.code).toBe("SearchIncomplete");
    expect(cursors).toHaveLength(32);
    const failure = faulted(error, { as: "tester" });

    expect(failure.code).toBe(2);
    expect(failure.prompt.tag).toBe("SearchIncomplete");
    expect(failure.prompt.why).toContain("searched 32 pages beforeSeq 68");
    expect(failure.prompt.why).toContain("Use the full message ID");
  })
);

it.effect("the lookup deadline reports the last completed page", () =>
  Effect.gen(function* timedSearch() {
    const stalled = yield* Deferred.make<null>();

    const search = yield* locateRead("missing").pipe(
      Effect.provide(
        Layer.mock(Inbox, {
          readPage: (options) =>
            options.scope === "history" && options.beforeSeq === 17
              ? Deferred.succeed(stalled, null).pipe(
                  Effect.andThen(Effect.never)
                )
              : Effect.succeed({
                  messages: [],
                  nextBeforeSeq: 17,
                  throughSeq: 18,
                  unreadable: [],
                }),
        })
      ),
      Effect.flip,
      Effect.forkChild
    );

    yield* Deferred.await(stalled);

    yield* TestClock.adjust("60 seconds");

    const error = yield* Fiber.join(search);

    expect(error.code).toBe("SearchIncomplete");
    expect(error.reason).toContain("searched 1 page beforeSeq 17");
  })
);

it.live.prop(
  "inbox without --hold lists exactly the unsettled mail and writes nothing to the mailbox: no lease, no deliver, no ack",
  [Schema.Array(State).check(Schema.isMaxLength(5))],
  ([states]) =>
    Effect.gen(function* peekProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const mails = yield* Effect.forEach(
        states.map((status, index) => ({ index, status })),
        ({ index, status }) =>
          mail(who, index + 1, status, {
            body: `message ${index}`,
            cc: [],
            thread: `thread-${index}`,
          })
      );

      const fake = fakeMailbox(mails);
      const out = captured();
      const wiring = harness(state, fake.http, [], { secrets: seeded(who) });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      yield* runRatking(["inbox", "--as", "tester", "--json"]).pipe(
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );

      const document = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Document)
      )(out.stdout.join("\n"));

      expect(document.ok).toBe(true);

      expect(document.messages?.map((message) => message.id)).toEqual(
        mails
          .filter(
            (entry) => entry.state === "accepted" || entry.state === "delivered"
          )
          .map((entry) => entry.event.receipt.message.messageId)
      );

      expect(writes(fake.calls)).toEqual([]);
      expect(mails.map((entry) => entry.state)).toEqual([...states]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 120_000 }
);

it.live(
  "inbox --hold refuses LeaseHeld naming the live holder's session and takes nothing: no acquire granted, no deliver, no ack, the holder's lease untouched",
  () =>
    Effect.gen(function* refusalProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const mails = yield* Effect.forEach([1, 2], (seq) =>
        mail(who, seq, "accepted", {
          body: `message ${seq}`,
          cc: [],
          thread: `thread-${seq}`,
        })
      );

      const holder = {
        did: who.tester.did,
        expiresAt: "2099-01-01T00:00:00.000Z",
        generation: 7,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "pi-session-live",
        },
        leaseId: LEASE_ID,
      };

      const fake = fakeMailbox(mails, holder);
      const out = captured();

      const wiring = harness(state, fake.http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      yield* runRatking(["inbox", "--as", "tester", "--hold", "--json"]).pipe(
        Effect.provideService(HoldWriter, captureHeld(out)),
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring),
        Effect.timeout("5 seconds")
      );

      const document = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Document)
      )(out.stdout.join("\n"));

      expect(document.ok).toBe(false);
      expect(document.error?.tag).toBe("LeaseHeld");
      expect(document.error?.why).toContain("pi-session-live");
      expect(yield* exitCode).toBe(4);
      expect(fake.lease()).toEqual(holder);

      expect(
        writes(fake.calls).filter(
          (call) => !call.nsid.endsWith(".acquireLease")
        )
      ).toEqual([]);

      expect(mails.map((entry) => entry.state)).toEqual([
        "accepted",
        "accepted",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 60_000 }
);

it.live.prop(
  "only an unknown waiting method on the first page falls back; failures and interruptions leave the lease free and mail untouched",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([gap]) =>
    Effect.gen(function* rollback() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;

      const letters = yield* Effect.forEach([1, 2, 3], (n) =>
        mail(who, n * gap, "accepted", { body: heldBody(n) })
      );

      for (const mode of [
        "down",
        "forbidden",
        "wrongCode",
        "badParams",
        "lostLease",
        "later",
        "moving",
        "stuck",
        "interrupt",
        "incomplete",
        "old",
      ] as const) {
        const state = yield* fs.makeTempDirectoryScoped();
        const fake = fakeMailbox(letters);
        const paused = yield* Deferred.make<boolean>();
        const pages: string[] = [];
        const warnings: string[] = [];

        const capture = Logger.layer([
          Logger.make(({ message, logLevel }) => {
            if (
              logLevel === "Warn" &&
              String(message).includes("listWaiting")
            ) {
              warnings.push(String(message));
            }
          }),
        ]);

        let pauseList = false;

        const http = HttpClient.make((request) => {
          const url = new URL(request.url);

          if (mode === "incomplete" && url.pathname.endsWith(".list")) {
            return Schema.encodeEffect(List.Output)({
              cursor: String(Number(url.searchParams.get("cursor") ?? 0) + 1),
              events: letters.map(({ event }) => ({
                ...event,
                $type: "sh.mschf.ratking.defs#messageEvent" as const,
              })),
              throughSeq: gap * 3,
            }).pipe(
              Effect.map((body) =>
                HttpClientResponse.fromWeb(request, Response.json(body))
              ),
              Effect.orDie
            );
          }

          if (pauseList && url.pathname.endsWith(".list")) {
            return Deferred.succeed(paused, true).pipe(
              Effect.andThen(Effect.never)
            );
          }

          if (!url.pathname.endsWith(".listWaiting")) {
            return fake.http.execute(request);
          }

          const before = url.searchParams.get("beforeSeq");
          pages.push(before ?? "start");

          if (
            mode === "later" ||
            mode === "moving" ||
            mode === "stuck" ||
            mode === "interrupt"
          ) {
            if (before === null) {
              return fake.http.execute(request);
            }

            expect(url.searchParams.get("throughSeq")).toBe(String(gap * 3));

            if (mode === "interrupt") {
              return Deferred.succeed(paused, true).pipe(
                Effect.andThen(Effect.never)
              );
            }

            if (mode !== "later") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    listed: [],
                    messages: [],
                    throughSeq: mode === "moving" ? gap * 4 : gap * 3,
                    ...(mode === "stuck"
                      ? { nextBeforeSeq: Number(before) }
                      : undefined),
                  })
                )
              );
            }
          }

          const failures = {
            badParams: [400, "InvalidRequest"],
            down: [503, "MailboxUnavailable"],
            forbidden: [403, "Forbidden"],
            incomplete: [404, "InvalidRequest"],
            later: [404, "InvalidRequest"],
            lostLease: [409, "LeaseMismatch"],
            old: [404, "InvalidRequest"],
            wrongCode: [404, "NotFound"],
          } as const;

          const [status, error] = failures[mode];

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ error }, { status })
            )
          );
        });

        const wiring = harness(state, http, [], { secrets: seeded(who) }).pipe(
          Layer.provideMerge(socketLayer)
        );

        yield* Effect.gen(function* reader() {
          yield* Directory.use((directory) =>
            directory.record("peer", who.peerDocument)
          );
          const inbox = yield* Inbox;
          yield* inbox.attach("tester");
          const shown: string[] = [];

          const hold = inbox.hold(
            ({ received }, ack) =>
              Effect.sync(() => shown.push(received.id)).pipe(
                Effect.andThen(ack)
              ),
            { session: "rollback" }
          );

          if (mode === "old" || mode === "interrupt") {
            pauseList = mode === "old";
            const readerFiber = yield* Effect.forkScoped(hold);
            yield* Deferred.await(paused);
            yield* Fiber.interrupt(readerFiber);
            pauseList = false;
            expect(fake.lease()).toBeUndefined();
            expect(shown).toEqual([]);
          }

          if (mode !== "interrupt") {
            const preview = yield* Effect.result(inbox.peek());

            if (mode === "old") {
              expect(
                Result.isSuccess(preview) && preview.success.messages.length
              ).toBe(3);
            } else {
              expect(Result.isFailure(preview)).toBe(true);

              if (mode === "incomplete" && Result.isFailure(preview)) {
                expect(preview.failure.reason).toContain(
                  "cannot check later receipts"
                );
              }
            }

            expect(yield* Effect.isSuccess(hold)).toBe(mode === "old");
          }

          if (mode === "down") {
            expect(yield* Effect.isFailure(inbox.peek({ afterSeq: 0 }))).toBe(
              true
            );
            yield* fs.makeDirectory(`${state}/cursors`, { recursive: true });
            yield* fs.writeFileString(
              `${state}/cursors/tester.json`,
              JSON.stringify({ afterSeq: 0 })
            );
            expect(yield* Effect.isFailure(inbox.peek())).toBe(true);
            expect((yield* inbox.peek({ all: true })).messages).toHaveLength(3);
          }

          const multi =
            mode === "moving" || mode === "stuck" || mode === "later";

          expect(warnings).toHaveLength(
            mode === "old" ? 3 : Number(mode === "incomplete") * 2
          );
          const attempts = mode === "old" ? 3 : 2 + Number(mode === "down") * 2;
          expect(pages).toHaveLength(multi ? 4 : attempts);
          expect(shown.length).toBe(mode === "old" ? 3 : 0);
          expect(fake.calls.some(({ nsid }) => nsid === List.Method.nsid)).toBe(
            mode === "old" || mode === "down"
          );
          expect(fake.lease()).toBeUndefined();
          expect(letters.map((row) => row.state)).toEqual(
            letters.map(() => (mode === "old" ? "acked" : "accepted"))
          );

          if (mode === "old") {
            yield* inbox.hold((_item, ack) => ack, {
              afterSeq: 0,
              session: "explicit",
            });
            expect(pages).toHaveLength(4);
          }
        }).pipe(Effect.provide(Layer.merge(wiring, capture)));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live.prop(
  "inbox --after checks current custody when ordered acknowledgements come more than 1000 events later",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 2 }))],
  ([count]) =>
    Effect.gen(function* delayedReceipts() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const letters = yield* Effect.forEach(
        Array.from({ length: count }, (_, n) => n + 1),
        (seq) => mail(who, seq, "accepted", { body: String(seq) })
      );

      const first = yield* Effect.fromOption(
        Option.fromUndefinedOr(letters.at(0))
      );

      const fake = fakeMailbox(
        letters.map((entry, index) => ({
          ...entry,
          state: index === count - 1 ? "delivered" : "acked",
        }))
      );

      const events = [
        ...letters.map(({ event }) => event),
        ...Array.from({ length: 1000 }, (_, n) => ({
          $type: "sh.mschf.ratking.defs#receiptEvent",
          receipt: {
            ...first.event.receipt,
            message: { ...first.event.receipt.message, messageId: fillerId(n) },
            seq: count + n + 1,
            state: "acked",
          },
          seq: count + n + 1,
        })),
        ...letters.slice(0, -1).map(({ event }, index) => ({
          $type: "sh.mschf.ratking.defs#receiptEvent",
          receipt: {
            ...event.receipt,
            seq: 1001 + count + index,
            state: "acked",
          },
          seq: 1001 + count + index,
        })),
      ];

      const http = HttpClient.make((request) => {
        const url = new URL(request.url);

        if (url.pathname.endsWith(".listWaiting")) {
          return fake.http.execute(request).pipe(
            Effect.flatMap((response) => response.json),
            Effect.map((body) =>
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...Schema.decodeUnknownSync(Schema.JsonObject)(body),
                  throughSeq: events.length,
                })
              )
            ),
            Effect.orDie
          );
        }

        if (!url.pathname.endsWith(".list")) {
          return fake.http.execute(request);
        }

        const start = Number(url.searchParams.get("cursor") ?? 0);

        return Schema.decodeUnknownEffect(Schema.toType(List.Output))({
          events: events.slice(start, start + 100),
          throughSeq: events.length,
          ...(start + 100 < events.length
            ? { cursor: String(start + 100) }
            : undefined),
        }).pipe(
          Effect.flatMap(Schema.encodeEffect(List.Output)),
          Effect.map((body) =>
            HttpClientResponse.fromWeb(request, Response.json(body))
          ),
          Effect.orDie
        );
      });

      const wiring = harness(state, http, [], { secrets: seeded(who) }).pipe(
        Layer.provideMerge(socketLayer)
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));
      const out = captured();
      yield* runRatking([
        "inbox",
        "--as",
        "tester",
        "--after",
        "0",
        "--json",
      ]).pipe(
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );

      const page = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            hasMore: Schema.Boolean,
            messages: Schema.Array(
              Schema.Struct({ id: Schema.String, state: Schema.String })
            ),
            throughSeq: Schema.Number,
          })
        )
      )(out.stdout.join("\n"));

      expect(page.throughSeq).toBe(1000);
      expect(page.hasMore).toBe(true);
      expect(page.messages).toEqual([
        {
          id: letters.at(-1)?.event.receipt.message.messageId,
          state: "delivered",
        },
      ]);
      expect(writes(fake.calls)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.live.prop(
  "inbox --hold on a free lease delivers every unsettled message once, acks each only after it was shown, and releases the lease",
  [Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 3 }))],
  ([count]) =>
    Effect.gen(function* holdProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const mails = yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index + 1),
        (seq) =>
          mail(who, seq + 1100, "accepted", {
            body: heldBody(seq),
            cc: [],
            thread: `thread-${seq}`,
          })
      );

      const previous = yield* mail(who, 1, "acked", {
        body: "older",
        cc: [],
        thread: "earlier",
      });

      const history = Array.from({ length: 1100 }, (_, index) => ({
        ...previous,
        event: { ...previous.event, seq: index + 1 },
      }));

      yield* fs.makeDirectory(`${state}/cursors`, { recursive: true });
      yield* fs.writeFileString(
        `${state}/cursors/tester.json`,
        JSON.stringify({ afterSeq: 1100 + count })
      );
      const fake = fakeMailbox([...history, ...mails]);
      const leases: (string | null)[] = [];

      const http = HttpClient.make((request) => {
        const url = new URL(request.url);

        if (url.pathname.endsWith(".listWaiting")) {
          leases.push(url.searchParams.get("leaseId"));
        }

        return fake.http.execute(request);
      });

      const shown: string[] = [];

      const out = captured((line) => {
        shown.push(
          `${line}|${fake.calls.filter((call) => call.nsid.endsWith(".ack")).length}`
        );
      });

      const wiring = harness(state, http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const preview = captured();

      yield* runRatking(["inbox", "--as", "tester", "--json"]).pipe(
        Effect.provideService(Console.Console, preview.console),
        Effect.provideService(Wiring, wiring)
      );

      const document = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Document)
      )(preview.stdout.join("\n"));

      expect(document.messages?.map(({ id }) => id)).toEqual(
        mails.map(({ event }) => event.receipt.message.messageId)
      );
      expect(writes(fake.calls)).toEqual([]);
      const previewPages = leases.length;

      yield* runRatking(["inbox", "--as", "tester", "--hold"]).pipe(
        Effect.provideService(HoldWriter, captureHeld(out)),
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring),
        Effect.timeout("20 seconds")
      );

      const heldPages = leases.slice(previewPages);
      expect(heldPages.length).toBeGreaterThan(1);
      expect(heldPages).toEqual(heldPages.map(() => LEASE_ID));
      const nsids = fake.calls.map((call) => call.nsid.split(".").at(-1));

      expect(mails.map((entry) => entry.state)).toEqual(
        mails.map(() => "acked")
      );
      expect(nsids.filter((nsid) => nsid === "deliver")).toHaveLength(count);
      expect(nsids.filter((nsid) => nsid === "ack")).toHaveLength(count);
      expect(nsids.at(-1)).toBe("releaseLease");
      expect(fake.lease()).toBeUndefined();

      const lines = shown.filter((line) => line.startsWith("🐀 from"));

      expect(lines.map((line) => line.split("|")[1])).toEqual(
        lines.map((_, index) => String(index))
      );

      const last = mails.length;
      const id = mails.at(-1)?.event.receipt.message.messageId ?? "missing";
      const read = captured();
      const beforeRead = fake.calls.length;

      yield* runRatking(["read", id, "--as", "tester"]).pipe(
        Effect.provideService(Console.Console, read.console),
        Effect.provideService(Wiring, wiring)
      );

      expect(read.stdout.join("\n")).toContain(heldBody(last));

      const result = yield* Effect.gen(function* readInPi() {
        yield* Inbox.use((inbox) => inbox.attach("tester"));

        return yield* runAction("ratking", "5 seconds", { action: "read", id });
      }).pipe(Effect.provide(wiring));

      expect(result.isError).toBe(false);
      expect(result.text).toBe(heldBody(last));
      expect(
        fake.calls
          .slice(beforeRead)
          .filter(({ nsid }) => nsid.endsWith(".poll"))
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 120_000 }
);

it.live.prop(
  "ID reads and filter arrivals match a full scan across sequence gaps, held deliveries and acknowledgments",
  [
    Schema.Array(
      Schema.Struct({
        gap: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
        state: State,
      })
    )
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(6)),
  ],
  ([history]) =>
    Effect.gen(function* compareHistory() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      let seq = 0;

      const mails = yield* Effect.all(
        history.map((row) => {
          seq += row.gap;

          return mail(who, seq, row.state, { body: String(seq) });
        })
      );

      const fake = fakeMailbox(mails);
      const wiring = harness(state, fake.http, [], { secrets: seeded(who) });
      yield* Effect.gen(function* compareLookups() {
        yield* Directory.use((directory) =>
          directory.record("peer", who.peerDocument)
        );
        const inbox = yield* Inbox;
        yield* inbox.attach("tester");
        const full = yield* inbox.peek({ all: true });
        expect(full.messages).toHaveLength(mails.length);
        const start = fake.calls.length;

        for (const entry of full.messages) {
          const { id } = entry.received;
          expect(yield* locateRead(id)).toEqual(entry);
          expect(yield* locateReply(id)).toEqual(entry);
          expect(yield* attentionMessage(id)).toEqual(entry);
          const arrival = yield* inbox.filterArrival(id);
          expect(Option.getOrUndefined(arrival)?.received).toEqual(
            entry.received
          );
        }

        expect(fake.calls.slice(start).map(({ nsid }) => nsid)).toEqual(
          Array.from({ length: 4 * mails.length }, () => Page.Method.nsid)
        );

        for (const { received } of full.messages) {
          const prefix = received.id.slice(0, 4);

          const matches = full.messages.filter((entry) =>
            entry.received.id.startsWith(prefix)
          );

          const result = yield* Effect.result(attentionMessage(prefix));

          if (matches.length > 1) {
            expect(Result.isFailure(result) && result.failure).toMatchObject({
              code: "AmbiguousId",
            });
          } else {
            expect(result).toEqual(Result.succeed(matches[0]));
          }
        }
      }).pipe(Effect.provide(wiring));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const Settled = Schema.Literals(["accepted", "delivered", "acked", "expired"]);

const PATHS = {
  accepted: [],
  acked: ["queued", "delivered", "acked"],
  delivered: ["queued", "delivered"],
  expired: ["expired"],
} as const;

const StatedDocument = Schema.fromJsonString(
  Schema.Struct({
    held: Schema.optionalKey(
      Schema.Array(Schema.Struct({ id: Schema.String }))
    ),
    messages: Schema.optionalKey(
      Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }))
    ),
    ok: Schema.Boolean,
  })
);

it.live.prop(
  "inbox folds later receipt events over each message event's accepted snapshot: peek lists only unsettled mail at its current state, --all shows settled state, and --hold drains exactly the unsettled mail",
  [Schema.Array(Settled).check(Schema.isMaxLength(4))],
  ([finals]) =>
    Effect.gen(function* foldProof() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;

      const mails = yield* Effect.forEach(
        finals.map((final, index) => ({ final, index })),
        ({ final, index }) =>
          mail(who, index + 1, "accepted", {
            body: `message ${index}`,
            cc: [],
            thread: `thread-${index}`,
          }).pipe(Effect.map((entry) => ({ entry, final })))
      );

      const receipts = mails.flatMap(({ entry, final }) =>
        PATHS[final].map((state) => ({ entry, state }))
      );

      const events = [
        ...mails.map(({ entry }) => entry.event),
        ...receipts.map(({ entry, state }, index) => ({
          $type: "sh.mschf.ratking.defs#receiptEvent" as const,
          receipt: {
            ...entry.event.receipt,
            seq: mails.length + index + 1,
            state,
          },
          seq: mails.length + index + 1,
        })),
      ];

      const settled = new Map(
        mails.flatMap(({ entry, final }) =>
          final === "acked" || final === "expired"
            ? [[entry.event.receipt.message.messageId, final] as const]
            : []
        )
      );

      const unsettledIds = mails
        .filter(({ final }) => final === "accepted" || final === "delivered")
        .map(({ entry }) => entry.event.receipt.message.messageId);

      const run = (args: readonly string[]) =>
        Effect.gen(function* runOnce() {
          const state = yield* fs.makeTempDirectoryScoped();

          const fake = fakeMailbox(
            mails.map(({ entry, final }) => ({ ...entry, state: final }))
          );

          const http = HttpClient.make((request) => {
            const url = new URL(request.url);

            if (url.pathname.endsWith(".list")) {
              const after = Number(url.searchParams.get("afterSeq") ?? 0);

              return Schema.decodeUnknownEffect(Schema.toType(List.Output))({
                events: events.filter((event) => event.seq > after),
                throughSeq: events.length,
              }).pipe(
                Effect.flatMap(Schema.encodeEffect(List.Output)),
                Effect.map((body) =>
                  HttpClientResponse.fromWeb(request, Response.json(body))
                ),
                Effect.orDie
              );
            }

            if (url.pathname.endsWith(".deliver")) {
              const text = Predicate.isTagged(request.body, "Uint8Array")
                ? new TextDecoder().decode(request.body.body)
                : "{}";

              const settledAs = [...settled].find(([id]) => text.includes(id));

              if (settledAs !== undefined) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {
                        error: "InvalidTransition",
                        message:
                          settledAs[1] === "expired"
                            ? "Expired message"
                            : "Message already settled",
                      },
                      { status: 409 }
                    )
                  )
                );
              }
            }

            return fake.http.execute(request);
          });

          const out = captured();

          const wiring = harness(state, http, [], {
            secrets: seeded(who),
          }).pipe(Layer.provideMerge(socketLayer));

          yield* Directory.use((directory) =>
            directory.record("peer", who.peerDocument)
          ).pipe(Effect.provide(wiring));

          yield* runRatking([
            "inbox",
            "--as",
            "tester",
            "--json",
            ...args,
          ]).pipe(
            Effect.provideService(HoldWriter, captureHeld(out)),
            Effect.provideService(Console.Console, out.console),
            Effect.provideService(Wiring, wiring),
            Effect.timeout("20 seconds")
          );

          const document = yield* Schema.decodeUnknownEffect(StatedDocument)(
            out.stdout.join("\n")
          );

          expect(document.ok).toBe(true);

          return { document, fake };
        });

      const peeked = yield* run([]);

      expect(peeked.document.messages?.map(({ id }) => id)).toEqual(
        unsettledIds
      );

      const all = yield* run(["--all"]);

      expect(
        all.document.messages?.map(({ id, state }) => [id, state])
      ).toEqual(
        mails.map(({ entry, final }) => [
          entry.event.receipt.message.messageId,
          final,
        ])
      );

      const held = yield* run(["--hold"]);

      expect(held.document.held?.map(({ id }) => id)).toEqual(unsettledIds);

      if (unsettledIds.length === 0) {
        expect(
          held.fake.calls.filter(({ nsid }) => nsid.endsWith(".deliver"))
        ).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 180_000 }
);
