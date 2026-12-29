import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  Letter,
  letterOf,
  mailIn,
  openShown,
  ROUTER,
} from "./shown-fixture.ts";
import type { DetailsValue } from "./shown-fixture.ts";

const Case = Schema.Struct({
  letters: Schema.NonEmptyArray(Letter).check(Schema.isMaxLength(4)),
  way: Schema.Literals(["copy", "quiet", "settled", "waking"]),
});

const FIELDS = [
  "body",
  "canRead",
  "cc",
  "ccNames",
  "did",
  "encrypted",
  "from",
  "id",
  "kind",
  "label",
  "quiet",
  "reason",
  "relay",
  "replyTo",
  "sentBy",
  "settled",
  "summary",
  "thread",
  "to",
  "verified",
  "via",
];

it.effect.prop(
  "shown mail names the trusted router that delivered it, in the session and in the message event; every other letter keeps exactly the old fields",
  [Case],
  ([{ letters, way }]) =>
    Effect.gen(function* routerDetails() {
      const box = yield* openShown();

      const sent = letters.map((letter, index) => ({
        letter,
        mail: letterOf(letter, way, `mail-${index}`),
      }));

      for (const { mail } of sent) {
        yield* box.deliver(mail, way === "settled");
      }

      box.startTurn();

      const check = (
        seen: readonly DetailsValue[],
        extra: readonly string[]
      ) => {
        expect(seen).toHaveLength(sent.length);

        for (const { letter, mail } of sent) {
          const details = seen
            .map((item) => new Map(Object.entries(item)))
            .find((item) => item.get("id") === mail.id);

          const routed = letter.sender === "router";

          expect([...(details?.keys() ?? [])].toSorted()).toEqual(
            [
              ...FIELDS,
              ...extra,
              ...(routed ? ["threadRouter"] : []),
            ].toSorted()
          );
          expect(details?.get("threadRouter")).toEqual(
            routed
              ? { did: ROUTER, encrypted: letter.encrypted, name: "router" }
              : undefined
          );
          expect(details?.get("verified")).toBe(
            letter.sender === "stranger" ? false : letter.verified
          );
          expect(details?.get("relay")).toEqual(
            letter.sender === "relay"
              ? { did: ROUTER, encrypted: letter.encrypted, name: "router" }
              : undefined
          );
        }
      };

      check(box.shown.flatMap(mailIn), way === "settled" ? [] : ["bodyLimit"]);

      if (way === "settled") {
        expect(box.announced).toEqual([]);
      } else {
        check(box.announced, []);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 300 } }
);
