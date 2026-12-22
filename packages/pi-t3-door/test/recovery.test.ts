import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import type { Snapshot } from "../src/adapter.ts";
import { ReplySchema, Request, SocketReply } from "../src/contract.ts";
import type { Inbound } from "../src/contract.ts";
import { nativeSessionFile, readEndpoint } from "../src/host.ts";
import { openLedger } from "../src/ledger.ts";
import { callDoor, serveDoor } from "../src/socket.ts";

const threadId = "thread";

const createdAt = "2026-01-01T00:00:00.000Z";

const configFor = (stateDir: string) => ({
  piSessionId: "pi",
  stateDir,
  threadId,
});

const original = (
  id: string,
  text: string,
  kind: Inbound["kind"] = "root"
): Inbound => ({ createdAt, id, kind, runId: "origin", text, threadId });

const recovered = (id: string, text: string) =>
  ReplySchema.cases.Complete.make({ entryId: id, text });

const interrupted = ReplySchema.cases.Interrupted.make({});

const snapshot: Snapshot = {
  messages: [],
  runs: [{ id: "origin", status: "failed", userMessageId: "root" }],
  thread: { id: threadId },
  turnItems: [],
};

const memoryDir = "/dev/shm";

const fixtureDir = Effect.gen(function* fixtureDir() {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs
    .makeTempDirectoryScoped({ directory: memoryDir, prefix: "door-" })
    .pipe(Effect.catch(() => fs.makeTempDirectoryScoped({ prefix: "door-" })));
});

it.effect.prop(
  "only unaccepted claims can be reclaimed; cancellation never replays or fires a down notice",
  [Schema.String],
  ([text]) =>
    Effect.gen(function* inFlightRestart() {
      const settings = configFor(yield* fixtureDir);
      const toReclaim = original("claim", text);
      const toInterrupt = original("abort", text);
      const accepted = original("ack", text);
      const first = openLedger(settings);

      try {
        first.own();
        first.queue(toReclaim);
        first.queue(toInterrupt);
        first.queue(accepted);
        expect(first.claim()).toEqual(toReclaim);
        expect(first.claim()).toEqual(toInterrupt);
        first.interrupt([toInterrupt.id]);
        expect(first.claim()).toEqual(accepted);
        first.acknowledge(accepted.id, "pi-user");
        expect(() => {
          first.queue({ ...toReclaim, text: `${text}changed` });
        }).toThrow();
        expect(() => {
          first.queue({ ...toReclaim, runId: "another-run" });
        }).toThrow();
        expect(() => {
          first.queue({ ...toReclaim, threadId: "another-thread" });
        }).toThrow();
      } finally {
        first.close();
      }

      const restarted = openLedger(settings);

      try {
        restarted.own();
        restarted.recover();
        expect(restarted.claim()).toEqual(toReclaim);
        restarted.interrupt([toReclaim.id]);
        expect(restarted.claim()).toBeUndefined();
        expect(restarted.reply(toInterrupt.id)).toEqual(interrupted);
        expect(restarted.reply(accepted.id)).toEqual(interrupted);
        restarted.health(Date.parse(createdAt) + 60_001);
        expect(restarted.prepareOutbox(snapshot, "new")).toEqual([]);
      } finally {
        restarted.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { arbitrary: { runs: 15 }, timeout: 30_000 }
);

it.effect.prop(
  "a missing steer reply is recovered even when the same text was published for another ID",
  [Schema.String],
  ([value]) =>
    Effect.gen(function* recoverSteer() {
      const text = `Reply ${value}`;
      const settings = configFor(yield* fixtureDir);
      const root = original("root", text);
      const lost = original("unread-steer", text, "follow-up");
      const notOffered = original("preceding-job-failed", text, "follow-up");
      const empty = original("empty", "", "follow-up");
      const writer = openLedger(settings);

      try {
        for (const job of [root, lost, notOffered, empty]) {
          writer.queue(job);
          expect(writer.claim()).toEqual(job);
          writer.acknowledge(job.id, `pi-${job.id}`);
          writer.finish(job.id, recovered(`reply-${job.id}`, job.text));
        }

        writer.offerReply(root.id, root.runId, 1);
        writer.offerReply(lost.id, lost.runId, 2);
      } finally {
        writer.close();
      }

      const reader = openLedger(settings);

      try {
        const published = {
          ...snapshot,
          messages: [
            {
              attachments: [],
              createdAt,
              createdBy: "agent",
              creationSource: "provider",
              id: "assistant-1",
              role: "assistant",
              runId: "origin",
              streaming: false,
              text,
              threadId,
            },
          ],
          turnItems: [
            {
              messageId: "assistant-1",
              nativeItemRef: { nativeId: "provider-turn:m1:c0" },
              providerTurnId: "provider-turn",
              runId: "origin",
              type: "assistant_message",
            },
          ],
        };

        const pending = reader.prepareOutbox(published, "next");

        expect(reader.hasOffer(root.runId)).toBe(true);
        expect(pending.map((item) => item.id)).toEqual([
          `delayed:${lost.id}`,
          `delayed:${notOffered.id}`,
        ]);
        expect(pending.every((item) => item.text.endsWith(text))).toBe(true);
      } finally {
        reader.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { arbitrary: { runs: 15 }, timeout: 30_000 }
);

it.effect(
  "a multi-MiB answer uses a small ready receipt and is read verbatim from the same ledger",
  () =>
    Effect.gen(function* durableReply() {
      const stateDir = yield* fixtureDir;
      const settings = configFor(stateDir);
      const job = original("long", "typed");
      const text = `\`\`\`text\n${"🧪xy\r\n".repeat(420_000)}\n\`\`\`\n[link](https://example.com)`;
      const saved = recovered("pi-assistant", text);
      const ledger = openLedger(settings);
      const separateReader = openLedger(settings);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          separateReader.close();
          ledger.close();
        })
      );

      ledger.queue(job);
      expect(ledger.claim()).toEqual(job);
      ledger.acknowledge(job.id, "pi-user");

      const stop = yield* serveDoor(stateDir, (request) =>
        ledger.isSettled(request.id)
          ? SocketReply.cases.Ready.make({})
          : undefined
      );

      yield* Effect.addFinalizer(() => Effect.sync(stop));

      ledger.finish(job.id, saved);
      expect(Buffer.byteLength(text)).toBeGreaterThan(3 * 1024 * 1024);
      expect(
        yield* callDoor(stateDir, Request.cases.Result.make({ id: job.id }))
      ).toEqual(SocketReply.cases.Ready.make({}));
      expect(separateReader.reply(job.id)).toEqual(saved);
    }).pipe(Effect.provide(NodeFileSystem.layer))
);

it.effect(
  "socket and native files refuse symlinks and insecure modes; a lost pointer does not leak a socket",
  () =>
    Effect.gen(function* privateEndpoints() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixtureDir;
      const dir = `${root}/real`;
      const alias = `${root}/alias`;
      const pointer = `${dir}/endpoint`;
      const native = `${dir}/rpc-native.jsonl`;

      yield* fs.makeDirectory(dir, { mode: 0o700 });
      yield* fs.symlink(dir, alias);
      expect(() => openLedger(configFor(alias))).toThrow();
      expect(
        yield* Effect.flip(
          serveDoor(alias, () => SocketReply.cases.Accepted.make({}))
        )
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          callDoor(alias, Request.cases.Result.make({ id: "anything" }))
        )
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          serveDoor(`${root}/${"x".repeat(104)}`, () =>
            SocketReply.cases.Accepted.make({})
          )
        )
      ).toBeDefined();

      const file = nativeSessionFile(dir);

      expect(file).toBe(native);
      yield* fs.chmod(file, 0o644);
      expect(() => nativeSessionFile(dir)).toThrow();
      yield* fs.remove(file);
      yield* fs.symlink(pointer, file);
      expect(() => nativeSessionFile(dir)).toThrow();

      const stop = yield* serveDoor(dir, () =>
        SocketReply.cases.Accepted.make({})
      );

      try {
        const socket = readEndpoint(dir);

        expect((yield* fs.stat(socket)).mode % 4096).toBe(0o600);
        yield* fs.chmod(socket, 0o660);
        expect(() => readEndpoint(dir)).toThrow();
        yield* fs.chmod(socket, 0o600);
        yield* fs.remove(pointer);
        yield* fs.writeFileString(pointer, "../wrong.sock", { mode: 0o600 });
        expect(() => readEndpoint(dir)).toThrow();
        yield* fs.remove(pointer);
      } finally {
        stop();
      }

      expect(
        (yield* fs.readDirectory(dir)).filter((name) => name.endsWith(".sock"))
      ).toEqual([]);
    }).pipe(Effect.provide(NodeFileSystem.layer))
);

it.effect(
  "ownership is exclusive and released with the database connection",
  () =>
    Effect.gen(function* acquireAfterClose() {
      const config = configFor(yield* fixtureDir);
      const first = openLedger(config);
      const second = openLedger(config);

      try {
        try {
          first.own();
          expect(() => {
            second.own();
          }).toThrow("exclusive ownership");
        } finally {
          first.close();
        }

        expect(() => {
          second.own();
        }).not.toThrow();
      } finally {
        second.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer))
);
