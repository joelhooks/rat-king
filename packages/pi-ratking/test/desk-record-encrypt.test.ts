import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  recordSummary,
  validateRecord,
} from "@rat-king/ratking-client/agentgraph";
import { RatKing } from "@rat-king/ratking-client/ratking";
import { Effect, FileSystem, Result, Schema } from "effect";
import { expect } from "vitest";

import {
  parseSend,
  render,
  resolveSendRecord,
} from "../../../stacks/nest/send.ts";
import { runAction } from "../src/tool.ts";

const deskRecords = (title: string) =>
  [
    [
      "sh.mschf.ratking.desk.item",
      {
        body: title,
        choices: [],
        createdAt: "2026-01-01T09:00:00.000Z",
        guard: { class: "outward", specifics: title },
        itemId: "sample-001",
        kind: "decision",
        project: "example",
        refs: [],
        stakes: "One invented line.",
        title,
        why: title,
      },
      "desk item",
    ],
    [
      "sh.mschf.ratking.desk.answer",
      {
        inReplyTo: "3m5abcde23456",
        itemId: "sample-001",
        note: title,
        project: "example",
        text: `### Q1. ${title}\nAnswer: Hold`,
        values: { path: "hold" },
      },
      "desk answer",
    ],
    [
      "sh.mschf.ratking.desk.update",
      {
        itemId: "sample-001",
        project: "example",
        state: "resolved",
        text: title,
      },
      "desk update",
    ],
  ] as const;

const capturing = (sent: unknown[]) => {
  const unavailable = Effect.die("Unexpected service call");

  return RatKing.of({
    ask: () => unavailable,
    attention: () => unavailable,
    directory: () => unavailable,
    editPreferences: () => unavailable,
    flush: unavailable,
    handled: () => unavailable,
    list: unavailable,
    lookup: () => unavailable,
    pending: unavailable,
    reply: () => unavailable,
    retire: () => unavailable,
    roles: unavailable,
    run: () => unavailable,
    send: (to, body, options) =>
      Effect.gen(function* capture() {
        const value = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Json)
        )(body).pipe(Effect.orDie);

        sent.push({ body: value, options, to });

        return { did: "did:web:example.invalid", id: "desk-1", seq: 1, to };
      }),
    status: unavailable,
  });
};

it.effect.prop(
  "the record action refuses an unencrypted desk record before sending and sends it encrypted with a title-free summary",
  [Schema.String, Schema.Boolean],
  ([title, explicitFalse]) =>
    Effect.gen(function* action() {
      for (const [type, record, summary] of deskRecords(title)) {
        const sent: unknown[] = [];
        const service = capturing(sent);

        const unsealed = {
          action: "record" as const,
          record,
          to: "joel-phone",
          type,
        };

        const refused = yield* runAction(
          "intercom",
          1000,
          explicitFalse ? { ...unsealed, encrypt: false } : unsealed
        ).pipe(Effect.provideService(RatKing, service));

        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("NOT SENT: DeskRecordNeedsEncrypt.");
        expect(refused.text).toContain("Pass encrypt: true");
        expect(sent).toEqual([]);

        const delivered = yield* runAction("intercom", 1000, {
          action: "record",
          encrypt: true,
          record,
          to: "joel-phone",
          type,
        }).pipe(Effect.provideService(RatKing, service));

        expect(delivered.isError).toBe(false);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          body: { $type: type, ...record },
          options: { encrypt: true, kind: "data", summary },
          to: "joel-phone",
        });
      }
    })
);

it.effect.prop(
  "desk record summaries never carry the title",
  [Schema.String],
  ([title]) =>
    Effect.gen(function* summaries() {
      for (const [type, record, summary] of deskRecords(title)) {
        expect(recordSummary(yield* validateRecord(type, record))).toBe(
          summary
        );
      }
    })
);

it.effect.prop(
  "nest send refuses an unencrypted desk record file and accepts it with --encrypt",
  [Schema.Boolean],
  ([encrypt]) =>
    Effect.gen(function* script() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = `${dir}/record.json`;
      const type = "sh.mschf.ratking.desk.update";

      const record = {
        itemId: "sample-001",
        project: "example",
        state: "resolved",
      };

      yield* fs.writeFileString(file, JSON.stringify(record));

      const request = Result.getOrThrow(
        parseSend([
          "--as",
          "acme-identity",
          "--to",
          "joel-phone",
          "--record",
          file,
          "--type",
          type,
          ...(encrypt ? ["--encrypt"] : []),
        ])
      );

      if (encrypt) {
        const resolved = yield* resolveSendRecord(request, false);
        expect(resolved.summary).toBe("desk update");
      } else {
        const verdict = yield* resolveSendRecord(request, false).pipe(
          Effect.flip
        );

        expect(render(verdict).stderr).toContain(
          "NOT SENT: DeskRecordNeedsEncrypt."
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
