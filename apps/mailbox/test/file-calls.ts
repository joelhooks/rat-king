// @effect-diagnostics nodeBuiltinImport:off -- The credential reader brings its own file service, so only node:fs sees every call.
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import { Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";

const isCallable = (
  value: unknown
): value is (...args: readonly unknown[]) => void =>
  Predicate.isFunction(value);

const calls = { busy: 0, total: 0 };

for (const [name, original] of Object.entries<unknown>({ ...nodeFs })) {
  if (!isCallable(original) || !(`${name}Sync` in nodeFs)) {
    continue;
  }

  const counted = new Proxy(original, {
    apply: (target, _self, args: readonly unknown[]) => {
      const done = args.at(-1);

      if (!isCallable(done)) {
        target(...args);

        return;
      }

      calls.busy += 1;
      calls.total += 1;

      target(...args.slice(0, -1), (...results: readonly unknown[]) => {
        calls.busy -= 1;
        done(...results);
      });
    },
  });

  Reflect.set(nodeFs, name, counted);
}

syncBuiltinESMExports();

export const fileCalls = () => calls.total;

export const filesIdle = TestClock.withLive(Effect.sleep("5 millis")).pipe(
  Effect.repeat({ until: () => calls.busy === 0 })
);
