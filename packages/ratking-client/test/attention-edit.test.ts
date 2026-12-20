import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import {
  defaultPreferences,
  defaultStatus,
} from "../../mailbox-client/src/attention.ts";
import { MailboxClientError } from "../../mailbox-client/src/error.ts";
import { Reasons, Verdicts } from "../src/attend.ts";
import { attentionReader } from "../src/attention.ts";
import { recordRuleVerdict } from "../src/record-visibility.ts";

const ruleId = Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 0 }));

const fixture = (statusFails: () => boolean) =>
  Effect.gen(function* makeFixture() {
    let prefs = defaultPreferences();

    const reader = yield* attentionReader(
      true,
      Effect.succeed({
        getPreferences: () => Effect.succeed(prefs),
        getStatus: () =>
          statusFails()
            ? Effect.fail(
                new MailboxClientError({ reason: "status read failed" })
              )
            : Effect.succeed(defaultStatus()),
        putPreferences: (value) =>
          Effect.sync(() => {
            prefs = value;

            return value;
          }),
        putStatus: () => Effect.die("Edits never write status"),
      })
    );

    return { prefs: () => prefs, reader };
  });

it.effect.prop(
  "a preferences edit that persists and then fails its status read leaves the local snapshot on the written preferences",
  [ruleId],
  ([n]) =>
    Effect.gen(function* driftProof() {
      let failStatus = false;
      const { prefs, reader } = yield* fixture(() => failStatus);

      yield* reader.refresh;
      failStatus = true;

      const outcome = yield* reader
        .editPrefs((current) =>
          Effect.succeed({
            ...current,
            rules: [
              {
                id: `r${String(n)}`,
                match: { from: "*" },
                route: "quiet" as const,
              },
            ],
          })
        )
        .pipe(Effect.result);

      expect(outcome._tag).toBe("Failure");
      expect((yield* reader.levers).prefs).toEqual(prefs());
      expect(prefs().rules?.map((rule) => rule.id)).toEqual([`r${String(n)}`]);
    })
);

it.live(
  "a preferences edit started inside another edit fails at once instead of deadlocking on the single permit",
  () =>
    Effect.gen(function* reentryProof() {
      const { prefs, reader } = yield* fixture(() => false);

      const outcome = yield* reader
        .editPrefs(() =>
          reader
            .editPrefs((current) => Effect.succeed(current))
            .pipe(Effect.map((value) => value.prefs))
        )
        .pipe(Effect.timeout("2 seconds"), Effect.flip);

      expect(outcome._tag).toBe("PrefsEditReentered");
      expect(prefs()).toEqual(defaultPreferences());
    })
);

it.prop(
  "on the real record path, a digest rule matches the sender resolved from the record's DID, not its claimed from",
  [Schema.Boolean],
  ([verified]) => {
    const verdict = recordRuleVerdict(
      {
        did: "did:web:imessage.mini.agents.example.invalid",
        from: "forged/name",
        id: "3n54record0001",
        levers: {
          enabled: true,
          prefs: {
            ...defaultPreferences(),
            rules: [
              {
                id: "bridge",
                match: { from: "imessage/mini" },
                minutes: 2,
                route: "digest",
              },
            ],
          },
        },
        record: { $type: "sh.mschf.agentgraph.checkin" },
        replyTo: Option.none(),
        sender: "imessage/mini",
        verified,
      },
      0
    );

    expect(verdict).toEqual(
      Verdicts.Later({
        reason: Reasons.lever({ facts: ["digest"], rule: "bridge" }),
        window: 120_000,
      })
    );
  }
);
