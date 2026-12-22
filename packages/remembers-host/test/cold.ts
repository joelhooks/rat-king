import { NodeRuntime } from "@effect/platform-node";
import { Effect, Exit, Runtime } from "effect";

import { replay } from "./retained.ts";
import type { application } from "./retained.ts";

export const start = (app: ReturnType<typeof application>) => {
  NodeRuntime.runMain(
    Effect.gen(function* coldStart() {
      const retained = yield* replay(process.cwd());

      return { ...app.probe(), retained };
    }),
    {
      teardown: (exit, done) => {
        if (Exit.isSuccess(exit)) {
          const background = process
            .getActiveResourcesInfo()
            .filter((resource) =>
              /Process|Worker|Timeout|TCP|UDP/u.test(resource)
            );

          process.stdout.write(
            JSON.stringify({ background, result: exit.value })
          );
        }

        Runtime.defaultTeardown(exit, done);
      },
    }
  );
};
