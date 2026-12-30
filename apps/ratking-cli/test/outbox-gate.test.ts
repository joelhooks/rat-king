import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { Directory } from "@rat-king/ratking-client/directory";
import * as Outbox from "@rat-king/ratking-client/outbox";
import { ProcessProbe } from "@rat-king/ratking-client/process-probe";
import { HeartbeatJson } from "@rat-king/ratking-client/reader-health";
import { readReceipts } from "@rat-king/ratking-client/receipt-ledger";
import {
  Clock,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { cliLogger, runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, people, seeded } from "./fixture.ts";

it.effect.prop(
  "a CLI-only send repairs accepted receipts without replaying or expiring unrelated parked mail",
  [Schema.Boolean],
  ([expired]) =>
    Effect.gen(function* localRepair() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = yield* fs.makeTempDirectoryScoped();
      const paths = Outbox.outboxPaths(path, state, "tester");
      const who = yield* people;
      const mailbox = fakeMailbox([]);
      const wiring = harness(state, mailbox.http, [], { secrets: seeded(who) });
      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const now = yield* Clock.currentTimeMillis;
      const id = "222222222222a";

      for (const messageId of [id, "222222222222b"]) {
        const envelope = yield* Schema.decodeUnknownEffect(
          Defs.EncryptedEnvelope
        )({
          aad: {
            messageId,
            recipientDid: who.peer.did,
            recipientKeyId: `${who.peer.did}#encryption`,
            senderDid: who.tester.did,
          },
          ciphertext: { $bytes: "AQ==" },
          enc: { $bytes: "AQ==" },
          suite: { aeadId: 0, kdfId: 0, kemId: 0 },
          version: 1,
        });

        const entry: Outbox.OutboxEntryValue = {
          deliverBy: expired ? now : now + 60_000,
          envelope,
          from: "tester",
          heldUntil: 0,
          intent: { wakeReason: "to", woke: true },
          messageId,
          queuedAt: now,
          reason: "parked",
          senderDid: who.tester.did,
          to: "peer",
          version: 1,
        };

        const file = yield* Outbox.enqueue(paths, entry, 0);

        if (messageId === id) {
          yield* Outbox.deferReceipt(file, entry, {
            acceptedAt: now,
            ackedAt: "unknown",
            from: "tester",
            id,
            recipientGeneration: "unknown",
            senderSession: "original",
            seq: 1,
            to: "peer",
          });
        }
      }

      yield* runRatking([
        "send",
        "--as",
        "tester",
        "--to",
        "peer",
        "--body",
        "new mail",
        "--json",
      ]).pipe(
        Effect.provideService(Console.Console, captured().console),
        Effect.provideService(Wiring, wiring)
      );

      expect(mailbox.sends).toHaveLength(1);
      expect(yield* readReceipts(state, { from: "tester" })).toContainEqual(
        expect.objectContaining({ id, senderSession: "original" })
      );
      yield* TestClock.adjust(Outbox.IN_FLIGHT_MS + 1);
      yield* Outbox.repairReceipts(paths, { alive: () => true, pid: 1 });

      expect(yield* fs.readDirectory(paths.queue)).toHaveLength(1);
      expect(yield* Outbox.count(paths)).toBe(1);
      expect(yield* fs.exists(paths.failed)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 30_000 }
);

const queuedSend = Schema.fromJsonString(
  Schema.Struct({
    command: Schema.Literal("send"),
    ok: Schema.Literal(true),
    queued: Schema.Struct({
      deliverBy: Schema.String,
      id: Schema.String,
      outbox: Schema.Int,
      sealed: Schema.Boolean,
      to: Schema.String,
    }),
  })
);

const LIVE_PID = 4242;

const DEAD_PID = 4343;

it.live.each([
  ["none", true],
  ["none", false],
  ["live", true],
  ["live", false],
  ["dead", true],
  ["dead", false],
] as const)(
  "a CLI send the mailbox cannot confirm queues only when a live reader for that name runs on this host, and pending then delivers it once under the same id; otherwise it stays a loud exit 3 with nothing parked; the queued receipt says whether the letter is sealed (reader: %s, sealed: %s)",
  ([reader, encrypt]) =>
    Effect.gen(function* gate() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = yield* fs.makeTempDirectoryScoped();
      const home = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const mailbox = fakeMailbox([]);
      let down = true;

      const http = HttpClient.make((request) =>
        down && request.url.endsWith(".send")
          ? mailbox.http
              .execute(request)
              .pipe(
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
          : mailbox.http.execute(request)
      );

      const wiring = harness(state, http, [], { secrets: seeded(who) });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      if (reader !== "none") {
        const now = DateTime.nowUnsafe();

        yield* fs.makeDirectory(path.join(state, "readers"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(state, "readers", "tester.json"),
          yield* Schema.encodeEffect(HeartbeatJson)({
            lastConsumeOk: now,
            lastError: null,
            leaseHeldSince: now,
            name: "tester",
            pid: reader === "live" ? LIVE_PID : DEAD_PID,
            startedAt: now,
            state: "Live",
            updatedAt: now,
          })
        );
      }

      const output = captured();

      const cli = (args: readonly string[]) =>
        runRatking([...args, "--as", "tester", "--json"]).pipe(
          Effect.provide(cliLogger),
          Effect.provideService(Console.Console, output.console),
          Effect.provideService(Wiring, wiring),
          Effect.provideService(ProcessProbe, {
            alive: (pid) => pid === LIVE_PID,
            pid: 1,
          }),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { HOME: home } })
            )
          )
        );

      yield* cli([
        "send",
        "--to",
        "peer",
        "--body",
        "hello",
        ...(encrypt ? ["--encrypt"] : []),
      ]);

      const { exitCode } = process;
      process.exitCode = undefined;

      const parked = yield* Outbox.count(
        Outbox.outboxPaths(path, state, "tester")
      );

      expect(exitCode).toBe(reader === "live" ? undefined : 3);
      expect(parked).toBe(reader === "live" ? 1 : 0);
      expect(output.stdout.join("\n")).toContain(
        reader === "live" ? "queued" : "Uncertain"
      );

      const ids = new Set(
        mailbox.sends.map((envelope) => envelope.aad.messageId)
      );

      const attempts = mailbox.sends.length;

      const receipt =
        reader === "live"
          ? yield* Schema.decodeEffect(queuedSend)(output.stdout.at(-1) ?? "")
          : undefined;

      const check = (evidence: typeof Outbox.Delivery.Type) =>
        Effect.gen(function* deliveryReport() {
          yield* cli(["delivery", evidence.id]);
          expect(process.exitCode).toBeUndefined();
          expect(
            yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
              output.stdout.at(-1) ?? ""
            )
          ).toEqual({ command: "delivery", ok: true, ...evidence });
        });

      if (receipt !== undefined) {
        expect(receipt.queued.sealed).toBe(encrypt);
        yield* check({
          deliverBy: receipt.queued.deliverBy,
          id: receipt.queued.id,
          state: "queued",
        });
        expect(mailbox.sends).toHaveLength(attempts);
      }

      down = false;
      yield* cli(["pending"]);
      yield* cli(["pending"]);
      process.exitCode = undefined;

      if (receipt !== undefined) {
        yield* check({ id: receipt.queued.id, state: "delivered" });
      }

      expect(mailbox.sends).toHaveLength(
        attempts + (reader === "live" ? 1 : 0)
      );
      expect(
        new Set(mailbox.sends.map((envelope) => envelope.aad.messageId))
      ).toEqual(ids);
      expect(
        yield* Outbox.count(Outbox.outboxPaths(path, state, "tester"))
      ).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);
