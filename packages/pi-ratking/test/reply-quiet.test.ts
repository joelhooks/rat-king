import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { attend, formatReason } from "@rat-king/ratking-client/attend";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import type { PayloadValue } from "@rat-king/ratking-client/payload";
import { Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import { runAction } from "../src/tool.ts";
import { receiverFixture } from "./thread-fixture.ts";

const replies = [undefined, false, true].flatMap((quiet) =>
  [true, false].map((asks) => ({ asks, quiet }))
);

it.live.prop(
  "a reply is quiet only when its own sender says so, whatever the message it answers was, and a quiet request warns its sender",
  [Schema.Struct({ encrypted: Schema.Boolean, original: Schema.Boolean })],
  ([sample]) =>
    Effect.gen(function* replyQuiet() {
      const original: PayloadValue = {
        body: "Nothing has been sent.",
        from: "sender",
        kind: "message",
        to: "tester",
        ...(sample.original ? { quiet: true as const } : undefined),
      };

      const receipts: string[] = [];

      const { outgoing, received } = yield* receiverFixture(
        [
          {
            body: yield* Schema.encodeEffect(PayloadJson)(original),
            encrypted: sample.encrypted,
            from: "sender",
          },
        ],
        {},
        "",
        (replyTo) =>
          Effect.forEach(
            replies,
            ({ asks, quiet }) =>
              runAction("ratking", 600, {
                action: "reply",
                encrypt: sample.encrypted,
                message: asks
                  ? "Not carded yet. Check the show, then resend."
                  : "Noted.",
                replyTo,
                ...(quiet === undefined ? undefined : { quiet }),
              }).pipe(
                Effect.tap(({ text }) =>
                  Effect.sync(() => {
                    receipts.push(text);
                  })
                ),
                Effect.orDie
              ),
            { concurrency: 1, discard: true }
          )
      );

      const [arrived] = received;

      expect(
        arrived !== undefined && "body" in arrived && arrived.quiet === true
      ).toBe(sample.original);

      const seen = yield* Effect.forEach(
        outgoing,
        ({ body }, index) =>
          Effect.gen(function* readReply() {
            const reply = yield* Schema.decodeEffect(PayloadJson)(body);

            const verdict = attend(
              { kind: reply.kind ?? "message", quiet: reply.quiet === true },
              {},
              0,
              undefined,
              Option.none()
            );

            return {
              noWakeReceipt: receipts[index]?.includes(
                "sender: quiet copy, no wake"
              ),
              reason: formatReason(verdict.reason),
              verdict: verdict._tag,
              warned: receipts[index]?.includes("follow up without quiet"),
            };
          }),
        { concurrency: 1 }
      );

      expect(seen).toEqual(
        replies.map(({ asks, quiet }) =>
          quiet === true
            ? {
                noWakeReceipt: true,
                reason: "quiet: sender",
                verdict: "Next",
                warned: asks,
              }
            : {
                noWakeReceipt: false,
                reason: "woken: reply",
                verdict: "Now",
                warned: false,
              }
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 30_000 }
);

it.live.prop(
  "a new quiet request warns its sender, and a quiet answer to an ask never does",
  [Schema.Literals(["send", "reply"]), Schema.Literals(["message", "ask"])],
  ([action, kind]) =>
    Effect.gen(function* quietWarning() {
      const receipts: string[] = [];

      const original: PayloadValue = {
        body: "Which show?",
        from: "sender",
        kind,
        to: "tester",
      };

      yield* receiverFixture(
        [
          {
            body: yield* Schema.encodeEffect(PayloadJson)(original),
            encrypted: false,
            from: "sender",
          },
        ],
        {},
        "",
        (replyTo) =>
          runAction("ratking", 600, {
            action,
            message: "Please check the show.",
            quiet: true,
            ...(action === "send" ? { to: "alpha" } : { replyTo }),
          }).pipe(
            Effect.tap(({ text }) =>
              Effect.sync(() => {
                receipts.push(text);
              })
            ),
            Effect.orDie
          )
      );

      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.includes("follow up without quiet")).toBe(
        action === "send" || kind === "message"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 30_000 }
);
