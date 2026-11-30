import { it } from "@effect/vitest";
import { Config, ConfigProvider, Effect, Schema } from "effect";
import { expect } from "vitest";

import { shellIdentity } from "../src/shell-identity.ts";

const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,36}$/u));

it.effect.prop(
  "a Pi publishes its selected name for Bash without feeding that name into its next identity selection",
  [Id, Schema.Boolean],
  ([session, child]) =>
    Effect.gen(function* stamp() {
      const original = child
        ? { RATKING_NAME: "project/parent", RATKING_PI_SESSION: "parent" }
        : { RATKING_NAME: "project/row" };

      const env = {
        ...original,
        CLAUDE_CODE_SESSION_ID: "foreign",
        CODEX_SESSION_ID: "foreign",
        CODEX_THREAD_ID: "foreign",
        GROK_SESSION_ID: "foreign",
        OPENCODE_SESSION_ID: "foreign",
        T3CODE_THREAD_ID: "separate-t3-thread",
      };

      const shell = shellIdentity(env);

      expect(env).toEqual({
        ...original,
        T3CODE_THREAD_ID: "separate-t3-thread",
      });

      shell.publish(session, "project/selected");

      expect(env).toEqual({
        RATKING_NAME: "project/selected",
        RATKING_PI_SESSION: session,
        T3CODE_THREAD_ID: "separate-t3-thread",
      });

      const launcherName = yield* Config.String("RATKING_NAME").pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, shell.config())
      );

      expect(launcherName).toBe(original.RATKING_NAME);

      shell.reset();

      expect(env).toEqual({
        ...original,
        T3CODE_THREAD_ID: "separate-t3-thread",
      });
    })
);
