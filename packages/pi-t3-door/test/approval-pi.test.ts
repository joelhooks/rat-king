/* oxlint-disable typescript/promise-function-async -- Effect owns the agent fixture's Promises. */
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, DateTime, Effect, FileSystem, Schema } from "effect";
import { expect, vi } from "vitest";

import { encodeAdmittedEnvelope } from "../src/admission-client.ts";
import { approvalMail } from "../src/approval-mail.ts";
import { approval } from "../src/approval.ts";
import { Request, label, unverified } from "../src/contract.ts";
import { CountersignRefusal } from "../src/countersign.ts";
import type { ReadAdmission } from "../src/countersign.ts";
import { hashMessage } from "../src/host.ts";
import { installDoor } from "../src/index.ts";
import { openLedger } from "../src/ledger.ts";
import { callDoor } from "../src/socket.ts";
import {
  deskDid,
  party,
  phoneDid,
  replyId,
  signYes,
} from "./approval-fixture.ts";
import { fixtureDir } from "./fixture-dir.ts";
import { ledgerRows, transcriptSyncs } from "./synced.ts";

const threadId = "sample-thread";

const toolName = "t3_door_countersign";

const action = "Refund Alice $49";

const proofType = "t3-door.countersign";

const shutdown = { reason: "quit", type: "session_shutdown" } as const;

it.live(
  "only an active, explicitly invoked Pi tool can request approval; admitted replies wake and recover proof",
  () =>
    Effect.gen(function* realApprovalDoor() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fixtureDir;

      const manager = SessionManager.create(directory, directory);
      const now = yield* Clock.currentTimeMillis;
      const createdAt = DateTime.formatIso(DateTime.makeUnsafe(now));
      const configPath = `${directory}/door.json`;

      const config = {
        notBefore: createdAt,
        piSessionId: manager.getSessionId(),
        readTokenFile: `${directory}/unused`,
        stateDir: `${directory}/state`,
        t3Origin: "http://127.0.0.1:3333",
        threadId,
      };

      yield* fs.writeFileString(configPath, JSON.stringify(config), {
        mode: 0o600,
      });

      manager.appendMessage({
        content: "synthetic",
        role: "user",
        timestamp: now,
      });
      manager.appendMessage({
        api: "fixture",
        content: [],
        model: "fixture",
        provider: "fixture",
        role: "assistant",
        stopReason: "stop",
        timestamp: now,
        usage: {
          cacheRead: 0,
          cacheWrite: 0,
          cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
          input: 0,
          output: 0,
          totalTokens: 0,
        },
      });

      const desk = yield* party(deskDid);
      const phone = yield* party(phoneDid);

      const admitted = new Map<
        string,
        { envelope: Defs.EncryptedEnvelopeValue; at: number }
      >();

      const sends: string[] = [];

      const fixtureMail = approvalMail(
        {
          request: () =>
            Effect.succeed({ body: "unused", kind: "text", status: 503 }),
        },
        {
          deskDid,
          deskName: "desk",
          phonePin: phone.document,
          signer: desk.signing.privateKey,
          signingKeyId: desk.signingId,
        }
      );

      const authority = yield* Schema.decodeEffect(
        Defs.Aad.schema.fields.recipientDid
      )(phoneDid);

      let authorityReads = 0;

      const mail = {
        ...fixtureMail,
        authority: Effect.sync(() => {
          authorityReads += 1;

          return {
            desk: desk.document,
            phone: phone.document,
            phoneDid: authority,
            phonePin: phone.document,
          };
        }),
        read: Effect.fnUntraced(function* read({
          messageId,
          recipientDid,
          senderDid,
        }: Parameters<ReadAdmission>[0]) {
          const entry = admitted.get(messageId);

          if (
            entry?.envelope.aad.recipientDid !== recipientDid ||
            entry.envelope.aad.senderDid !== senderDid
          ) {
            return yield* new CountersignRefusal({ reason: "admission" });
          }

          return {
            envelopeJson: encodeAdmittedEnvelope(entry.envelope),
            receivedAt: entry.at,
          };
        }),
        send: (envelope: Defs.EncryptedEnvelopeValue) =>
          Effect.gen(function* send() {
            const at = yield* Clock.currentTimeMillis;
            const { messageId } = envelope.aad;
            admitted.set(messageId, { at, envelope });
            sends.push(messageId);
          }),
      };

      const ledger = openLedger(config);
      yield* Effect.addFinalizer(() => Effect.sync(ledger.close));

      const transcriptFile = manager.getSessionFile();

      if (transcriptFile === undefined) {
        throw new Error("Expected a persisted Pi fixture transcript");
      }

      const used = yield* ledgerRows(
        config.stateDir,
        "SELECT message_id AS id FROM countersign_use"
      );

      const syncs = yield* transcriptSyncs(transcriptFile, used);

      const queue = (id: string) => {
        const inbound = {
          createdAt,
          id,
          kind: "root" as const,
          runId: `run-${id}`,
          text: "go synthetic",
          threadId,
        };

        const message = {
          content: label(inbound),
          metadata: unverified(inbound),
          role: "user" as const,
          timestamp: now,
        };

        const entryId = manager.appendMessage(message);
        ledger.queue(inbound);
        ledger.acknowledge(inbound.id, entryId);

        return { entryId, inbound };
      };

      const first = queue("t3-first");
      const second = queue("t3-second");

      const proofEntries = () =>
        manager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "custom" && entry.customType === proofType
              ? [entry.data]
              : []
          );

      const wake =
        vi.fn<(notice: { did: string; id: string; replyTo: string }) => void>();

      const loader = new DefaultResourceLoader({
        agentDir: directory,
        cwd: directory,
        extensionFactories: [
          (pi: ExtensionAPI) => {
            installDoor(pi, configPath, unverified, mail);
            wake.mockImplementation((notice) => {
              pi.events.emit("ratking/message", notice);
            });
          },
        ],
        noContextFiles: true,
        noExtensions: true,
        noPromptTemplates: true,
        noSkills: true,
        noThemes: true,
      });

      yield* Effect.promise(loader.reload.bind(loader, undefined));

      const { session } = yield* Effect.promise(
        createAgentSession.bind(undefined, {
          agentDir: directory,
          cwd: directory,
          noTools: "all",
          resourceLoader: loader,
          sessionManager: manager,
        })
      );

      const runner = session.extensionRunner;
      const tool = runner.getToolDefinition(toolName);

      if (tool === undefined) {
        throw new Error("Approval tool not registered");
      }

      const input = {
        action,
        messageId: first.inbound.id,
        sensitivity: "customer-data",
      };

      const invoke = (raw: typeof input) =>
        Effect.promise((signal) =>
          tool.execute(
            "fixture-call",
            raw,
            signal,
            undefined,
            runner.createToolContext("fixture-call", signal)
          )
        );

      const stop = () => Effect.promise(runner.emit.bind(runner, shutdown));
      yield* Effect.addFinalizer(() =>
        stop().pipe(Effect.ensuring(Effect.sync(session.dispose.bind(session))))
      );

      expect(yield* invoke(input)).toMatchObject({
        details: { reference: "authority", state: "refused" },
        isError: true,
      });
      const errors: string[] = [];
      yield* Effect.promise(
        session.bindExtensions.bind(session, {
          onError: (error) => {
            errors.push(error.error);
          },
        })
      );
      expect(sends).toEqual([]);

      for (const invalid of [
        { ...input, action: "a".repeat(49) },
        { ...input, action: "Refund\tAlice" },
        { ...input, messageId: "space here" },
        { ...input, sensitivity: "unspecified" },
      ]) {
        expect(yield* invoke(invalid)).toMatchObject({
          details: { reference: "malformed", state: "refused" },
          isError: true,
        });
      }

      expect(sends).toEqual([]);
      expect(authorityReads).toBe(0);

      const request = yield* invoke(input);
      const [askId] = sends;

      if (askId === undefined) {
        throw new Error("No ask admitted");
      }

      expect(request).toStrictEqual({
        content: [
          {
            text: "Countersign requested. This is not approval.",
            type: "text",
          },
        ],
        details: { reference: askId, state: "pending" },
      });
      expect(proofEntries()).toEqual([]);
      const reply = yield* signYes(phone, askId);
      admitted.set(replyId, {
        at: yield* Clock.currentTimeMillis,
        envelope: reply,
      });
      wake({ did: phoneDid, id: replyId, replyTo: askId });
      yield* Effect.promise(() =>
        vi.waitFor(
          () => {
            expect(proofEntries()).toHaveLength(1);
          },
          { timeout: 1500 }
        )
      );
      expect(proofEntries()[0]).toMatchObject({
        action,
        entryId: first.entryId,
        messageId: first.inbound.id,
        sessionId: config.piSessionId,
      });

      const use = (target: typeof first) =>
        callDoor(
          config.stateDir,
          Request.cases.CountersignUse.make({
            action,
            entryId: target.entryId,
            id: target.inbound.id,
            sessionId: config.piSessionId,
            sha256: hashMessage(target.inbound.text),
            threadId,
          })
        );

      expect((yield* use(first))._tag).toBe("CountersignAccepted");
      expect((yield* use(first))._tag).toBe("Unavailable");

      yield* invoke({ ...input, messageId: second.inbound.id });
      const [, secondAsk] = sends;

      if (secondAsk === undefined) {
        throw new Error("Second ask missing");
      }

      const secondReply = yield* signYes(phone, secondAsk, "3aaaaaaaaaaac");
      admitted.set(secondReply.aad.messageId, {
        at: yield* Clock.currentTimeMillis,
        envelope: secondReply,
      });
      yield* approval(ledger.countersign, config.piSessionId, mail, {
        append: () => {},
        list: () => [],
      }).reply(secondAsk, secondReply.aad.messageId, phoneDid);
      expect(proofEntries()).toHaveLength(1);
      expect((yield* use(second))._tag).toBe("Unavailable");
      yield* stop();
      yield* Effect.promise(() =>
        runner.emit({ reason: "resume", type: "session_start" })
      );
      expect(proofEntries()).toHaveLength(2);
      expect((yield* use(second))._tag).toBe("CountersignAccepted");
      expect(used()).toEqual([first.inbound.id, second.inbound.id]);
      expect(syncs.promisedTooEarly((id) => `"messageId":"${id}"`)).toEqual([]);
      expect(errors).toEqual([]);
    }).pipe(Effect.provide(NodeFileSystem.layer))
);
