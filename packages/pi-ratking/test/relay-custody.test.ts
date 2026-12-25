import { it } from "@effect/vitest";
import { openRelay, transferCustody } from "@rat-king/ratking-client/relay";
import type { RelayEntryValue } from "@rat-king/ratking-client/relay";
import { Arbitrary, Effect, Option, Result, Schema } from "effect";
import { expect } from "vitest";

it.effect.prop(
  "relay acceptance transfers custody; refusal waits for fallback display; journal replay never forwards twice",
  [Arbitrary.schema(Schema.Boolean)],
  ([accepted]) =>
    Effect.gen(function* proof() {
      let saved: readonly RelayEntryValue[] = [];
      const injected: string[] = [];
      const steps: string[] = [];

      const original = {
        body: "original",
        cc: false,
        did: "did:web:sender.invalid",
        from: "sender",
        id: "original-id",
        kind: "message" as const,
        label: Option.none<string>(),
        replyTo: Option.none<string>(),
        summary: Option.none<string>(),
        verified: true,
      };

      const build = () =>
        openRelay(
          {
            fallbackMinutes: 10,
            mode: "front",
            name: "desk",
            to: "desk/staff",
          },
          {
            inject: (inbound) =>
              Effect.sync(() => {
                injected.push(inbound.id);
              }),
            load: Effect.sync(() => saved),
            now: Effect.succeed(0),
            save: (entries) =>
              Effect.sync(() => {
                saved = entries;
              }),
          }
        );

      const relay = yield* build();
      const proposed = yield* relay.receive(original, false, true, 0);

      const ack = Effect.sync(() => {
        steps.push("ack");
      });

      const send = Effect.sync(() => {
        steps.push("send");
      }).pipe(
        Effect.andThen(
          accepted
            ? Effect.sync(() => {
                steps.push("accepted");
              })
            : Effect.fail("refused")
        )
      );

      expect(Option.isSome(proposed)).toBe(true);
      expect(steps).toEqual([]);

      const result = yield* transferCustody(
        send,
        relay.forwarded(original).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              steps.push("recorded");
            })
          )
        ),
        ack
      ).pipe(Effect.result);

      expect(Result.isSuccess(result)).toBe(accepted);
      expect(steps).toEqual(
        accepted ? ["send", "accepted", "recorded", "ack"] : ["send"]
      );

      if (!accepted) {
        yield* relay.failed(original);
        expect(injected).toEqual([original.id]);
        expect(steps).toEqual(["send"]);
      }

      const restarted = yield* build();
      const replay = yield* restarted.receive(original, false, true, 0, true);

      expect(Option.isNone(replay)).toBe(true);
      expect(yield* restarted.transferred(original)).toBe(accepted);
      expect(injected).toEqual(accepted ? [] : [original.id, original.id]);

      if (!accepted) {
        yield* ack;
        expect(steps).toEqual(["send", "ack"]);
      }
    })
);

it.effect.prop(
  "a front desk keeps two senders' mail apart when they use the same id: a confirmation closes the named sender's message, and closes neither when it names no sender",
  { named: Schema.Literals(["first", "nobody", "second"]) },
  ({ named }) =>
    Effect.gen(function* proof() {
      let saved: readonly RelayEntryValue[] = [];
      const senders = ["first", "second"];

      const originals = senders.map((from) => ({
        body: from,
        cc: false,
        did: `did:web:${from}.invalid`,
        from,
        id: "shared-id",
        kind: "message" as const,
        label: Option.none<string>(),
        replyTo: Option.none<string>(),
        summary: Option.none<string>(),
        verified: true,
      }));

      const relay = yield* openRelay(
        { fallbackMinutes: 10, mode: "front", name: "desk", to: "desk/staff" },
        {
          inject: () => Effect.void,
          load: Effect.sync(() => saved),
          now: Effect.succeed(0),
          save: (entries) =>
            Effect.sync(() => {
              saved = entries;
            }),
        }
      );

      for (const original of originals) {
        expect(
          Option.isSome(yield* relay.receive(original, false, true, 0))
        ).toBe(true);
      }

      yield* relay.handled({
        id: "shared-id",
        ...(named === "nobody"
          ? undefined
          : { did: `did:web:${named}.invalid` }),
      });

      expect(saved).toHaveLength(2);
      expect(yield* Effect.all(originals.map(relay.closed))).toEqual(
        senders.map((sender) => sender === named)
      );
    })
);
