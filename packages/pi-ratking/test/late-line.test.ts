import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { tid } from "@rat-king/mailbox-client";
import { Arbitrary, Clock, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { shownIds, WAKE_MESSAGE } from "../src/pending.ts";
import { ackMailbox } from "./failed-ack-fixture.ts";
import {
  addBy,
  PROJECT,
  session,
  splitNote,
  textOf,
} from "./pi-session-fixture.ts";
import type { Pi } from "./pi-session-fixture.ts";
import { eventually } from "./watched-clock.ts";

const HALF_HOUR = 1_800_000;

const MARGIN = 60_000;

const Age = Schema.Literals([
  0,
  HALF_HOUR - MARGIN,
  HALF_HOUR,
  3 * 3_600_000 + MARGIN,
  34 * 86_400_000 + MARGIN,
]);

const SPOKEN: Record<typeof Age.Type, string> = {
  0: "",
  [HALF_HOUR]: "30 min",
  [HALF_HOUR - MARGIN]: "",
  [3 * 3_600_000 + MARGIN]: "3 h",
  [34 * 86_400_000 + MARGIN]: "34 d",
};

it.live.prop(
  "however a letter or a turn notice reaches the agent, it says how long ago and when it was sent if that was half an hour ago or more, naming each late letter of a digest, and always below the header lines it would have had anyway; a wake never says it",
  [
    Arbitrary.schema(
      Schema.Array(
        Schema.Struct({
          age: Age,
          way: Schema.Literals(["copy", "direct", "quiet", "turn", "wake"]),
        })
      ).check(Schema.isMinLength(1), Schema.isMaxLength(6))
    ),
  ],
  ([letters]) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox({}, PROJECT);
      const real: Pi = { crashes: false, history: [], sent: [] };
      const pi = yield* session(box, real);
      const now = yield* Clock.currentTimeMillis;
      const posted = new Map<string, { age: typeof Age.Type; sent: number }>();

      for (const [index, { age, way }] of letters.entries()) {
        const sent = now - age - index;
        const id = tid(sent, index);
        yield* addBy(box, way, `mail ${index}`, id);
        posted.set(id, { age, sent });
      }

      const shown = () =>
        real.sent.flatMap(([message]) =>
          shownIds({ ...message, role: "custom" })
        );

      const last = yield* box.add("peer", {}, "sent", tid(now, letters.length));

      yield* eventually("everything to be received", () =>
        shown().includes(last)
      );

      yield* pi.turnUntil(
        "every letter to be shown",
        () => shown().length === letters.length + 1
      );

      for (const sent of real.sent) {
        const ids = shownIds({ ...sent[0], role: "custom" });
        const { note, rest } = splitNote(textOf(sent), "⏳");
        const [line = ""] = note;

        const late = ids.flatMap((id) => {
          const mail = posted.get(id);

          return mail === undefined ||
            SPOKEN[mail.age] === "" ||
            sent[0].customType === WAKE_MESSAGE
            ? []
            : [{ id, spoken: SPOKEN[mail.age], ...mail }];
        });

        expect(rest).not.toContain("⏳");
        expect(note).toHaveLength(late.length > 0 ? 1 : 0);

        for (const { id, sent: at, spoken } of late) {
          const when = `sent ${spoken} ago (${DateTime.formatIso(
            DateTime.makeUnsafe(at)
          )
            .slice(0, 16)
            .replace("T", " ")} UTC)`;

          expect(line).toContain(ids.length === 1 ? when : `id ${id} ${when}`);
        }

        expect(line.split(" ago (")).toHaveLength(late.length + 1);
      }

      yield* pi.end;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 }, timeout: 240_000 }
);
