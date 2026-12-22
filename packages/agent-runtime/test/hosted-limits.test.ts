/* oxlint-disable typescript/promise-function-async -- Injected fetch and Effect.tryPromise thunks return the transport Promise directly. */
import { it } from "@effect/vitest";
import { open } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  recipientDid,
  senderDid,
  testKeys,
} from "../../envelope/test/helpers.ts";
import { hostedLimits, limitsFor } from "../src/hosted-limits.ts";
import { originFetch } from "../src/model-egress.ts";
import { HarnessFailure } from "../src/port.ts";
import { sqliteFixture } from "./restart-storage.ts";

const budget = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 }))
);

it.prop(
  "only an explicit positive request budget per day and a named desk enable hosted work",
  [budget],
  ([requestCap]) => {
    const desk = { AGENT_NOTICE_DESK: "fixture/desk" };
    expect(limitsFor(desk)).toBeNull();
    expect(limitsFor({ AGENT_DAILY_REQUESTS: String(requestCap) })).toBeNull();
    const configured = { ...desk, AGENT_DAILY_REQUESTS: String(requestCap) };
    expect(limitsFor(configured)).toMatchObject({
      answers: 3,
      requestCap,
      windowMs: 600_000,
    });

    for (const invalid of [
      "0",
      `-${requestCap}`,
      `${requestCap}.5`,
      "NaN",
      "9007199254740992",
    ]) {
      expect(limitsFor({ ...desk, AGENT_DAILY_REQUESTS: invalid })).toBeNull();
      expect(
        limitsFor({ ...configured, AGENT_THREAD_ANSWERS: invalid })
      ).toBeNull();
      expect(
        limitsFor({ ...configured, AGENT_THREAD_WINDOW_MS: invalid })
      ).toBeNull();
      expect(
        limitsFor({ ...configured, AGENT_UNSETTLED_MS: invalid })
      ).toBeNull();
    }

    expect(
      limitsFor({ ...configured, AGENT_NOTICE_DESK: recipientDid })
    ).toBeNull();
  }
);

it.effect.prop(
  "signed parent chains share their root's slots through restart, but another root and the next window proceed",
  [budget, budget],
  ([answers, seconds]) =>
    Effect.gen(function* replies() {
      const db = yield* sqliteFixture;
      let now = 1000;
      const windowMs = seconds * 1000;

      const restart = () =>
        hostedLimits(
          { exec: (query, ...values) => db.prepare(query).all(...values) },
          { answers, desk: "desk", requestCap: 50, windowMs },
          () => now
        );

      let parent: Defs.MessageRefValue | undefined;

      for (let i = 0; i < answers; i += 1) {
        const messageId = `3m7x2ka4xv22${"abcdefgh"[i]}`;
        const key = `${senderDid}/${messageId}`;
        const request = `${recipientDid}/${messageId}`;
        expect(restart().reserve(request, key, parent)).toBeUndefined();
        expect(restart().reserve(request, key, parent)).toBeUndefined();
        parent = yield* Schema.decodeUnknownEffect(Defs.MessageRef)({
          messageId,
          senderDid,
        });
      }

      now += 25;

      for (let i = 0; i < answers; i += 1) {
        restart().answered(`${recipientDid}/3m7x2ka4xv22${"abcdefgh"[i]}`);
      }

      const held = () => restart().reserve("next", "reply", parent);
      expect(held()).toBe(now + windowMs);
      expect(restart().reserve("new root", "new answer")).toBeUndefined();
      now += windowMs - 1;
      expect(held()).toBe(now + 1);
      expect(db.prepare("SELECT id FROM agent_notices").all()).toHaveLength(1);
      now += 1;
      expect(held()).toBeUndefined();
    }).pipe(Effect.scoped)
);

it.live(
  "gateway retries spend one slot per outbound attempt; the next request cannot leave the agent",
  () =>
    Effect.gen(function* gateway() {
      const db = yield* sqliteFixture;

      const limits = hostedLimits(
        { exec: (query, ...values) => db.prepare(query).all(...values) },
        { answers: 3, desk: "desk", requestCap: 2, windowMs: 600_000 }
      );

      const url = "https://models.example.invalid/v1";
      const calls: string[] = [];

      const guarded = originFetch(
        url,
        () => {
          calls.push("outbound");

          return Promise.resolve(new Response("try later", { status: 429 }));
        },
        limits.charge
      );

      const controller = new AbortController();

      const attempt = () =>
        Effect.tryPromise(() => guarded(url, { signal: controller.signal }));

      yield* attempt();
      yield* attempt();
      const outcome = yield* attempt().pipe(Effect.raceFirst(limits.exhausted));
      controller.abort();
      expect(outcome).toBe(true);
      expect(calls).toHaveLength(2);
      expect(db.prepare("SELECT kind FROM agent_notices").all()).toMatchObject([
        { kind: "quota" },
      ]);
    })
);

it.effect.prop(
  "a thread only re-arms after a clean drain and a quiet window",
  [budget],
  ([windows]) =>
    Effect.gen(function* episode() {
      const db = yield* sqliteFixture;
      let now = 1000;

      const restart = () =>
        hostedLimits(
          { exec: (q, ...v) => db.prepare(q).all(...v) },
          { answers: 1, desk: "desk", requestCap: 500, windowMs: 1000 },
          () => now
        );

      const parent = yield* Schema.decodeUnknownEffect(Defs.MessageRef)({
        messageId: "3m7x2ka4xv22a",
        senderDid,
      });

      const count = () =>
        db.prepare("SELECT id FROM agent_notices").all().length;

      for (let i = 0; i < windows; i += 1) {
        const meter = restart();
        expect(
          meter.reserve(`request-${i}`, `reply-${i}`, parent)
        ).toBeUndefined();
        expect(meter.reserve("held", "answer", parent)).toBe(now + 1000);
        meter.drained();
        now += 1000;
        expect(count()).toBe(1);
      }

      const clear = restart();
      expect(clear.reserve("held", "answer", parent)).toBeUndefined();
      clear.drained();
      now += 1000;
      restart().reserve("fresh", "later", parent);
      expect(restart().reserve("next", "hold", parent)).toBe(now + 1000);
      expect(count()).toBe(2);
    }).pipe(Effect.scoped)
);

const unavailable = () => Effect.die("not used by notices");

it.effect(
  "a lost notice receipt retries the same sealed resume instructions once, even after reopening",
  () =>
    Effect.gen(function* retry() {
      const db = yield* sqliteFixture;

      const restart = () =>
        hostedLimits(
          { exec: (query, ...values) => db.prepare(query).all(...values) },
          { answers: 3, desk: "desk", requestCap: 2, windowMs: 1000 }
        );

      const keys = yield* testKeys();
      const sent: Defs.EncryptedEnvelopeValue[] = [];

      let id = 0;

      const flush = (desk = recipientDid, incident = 1, hosted = false) => {
        const meter = restart();
        meter.pause(incident);

        return meter.flush(
          {
            agreement: keys.recipient.privateKey,
            did: senderDid,
            resolve: () => Effect.succeed(keys.recipient.publicKey),
            signing: keys.sender.privateKey,
          },
          {
            read: unavailable,
            replyId: () => {
              id += 1;

              return Effect.succeed(`3m7x2ka4xv22${"abcdefgh"[id]}`);
            },
            write: unavailable,
          },
          {
            send: (envelope) => {
              sent.push(envelope);

              return sent.length === 1 || sent.length === 3
                ? Effect.fail(
                    new HarnessFailure({
                      operation: "send",
                      reason: "lost response",
                    })
                  )
                : Effect.void;
            },
          },
          () => Effect.succeed(desk),
          hosted ? [senderDid, desk] : [senderDid]
        );
      };

      yield* flush(recipientDid, 1, true);
      expect(sent).toHaveLength(0);
      yield* flush();
      yield* flush();
      yield* flush();
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual(sent[1]);

      for (const envelope of sent) {
        const payload = yield* open({
          envelope,
          recipientDid,
          recipientKey: keys.recipient.privateKey,
          recipientKeyId: `${recipientDid}#encryption`,
          resolveSigningKey: () => Effect.succeed(keys.sender.publicKey),
        });

        expect(payload.autoReply).toBe(true);
        expect(new TextDecoder().decode(payload.body)).toContain(
          "next wake resumes"
        );
      }

      yield* flush(recipientDid, 2);
      const replacement = "did:web:replacement.example.invalid";
      yield* flush(replacement, 3);
      expect(sent.slice(3).map((row) => row.aad.recipientDid)).toEqual([
        replacement,
        replacement,
      ]);
      expect(sent[2]?.aad.messageId).not.toEqual(sent[3]?.aad.messageId);
      expect(restart().hasNotices()).toBe(false);
    })
);
