import { Effect } from "effect";

import type { HostError, Interface } from "./host-shell.ts";
import { s3Script } from "./s3-script.ts";

const readsOnly = (argv: readonly string[]) =>
  (argv[0] === "systemctl" && argv[2] === "show") ||
  (argv[2] === s3Script && argv[6] === "pointer");

export const trackChanges = (shell: Interface) => {
  let changed = false;

  const mark = Effect.sync(() => {
    changed = true;
  });

  const marked = <A>(effect: Effect.Effect<A, HostError>) =>
    mark.pipe(Effect.andThen(effect));

  return {
    changed: () => changed,
    mark,
    shell: {
      ...shell,
      exec: (argv, diagnostics) =>
        readsOnly(argv)
          ? shell.exec(argv, diagnostics)
          : marked(shell.exec(argv, diagnostics)),
      mkdir: (input) => marked(shell.mkdir(input)),
      remove: (path) => marked(shell.remove(path)),
      rmdir: (path) => marked(shell.rmdir(path)),
      write: (input) => marked(shell.write(input)),
    } satisfies Interface,
  };
};

const nodeUp = (shell: Pick<Interface, "exec">, name: string) =>
  shell.exec(["systemctl", "--user", "is-active", name]).pipe(
    Effect.map(({ stdout }) =>
      ["active", "activating", "reloading"].includes(stdout.trim())
    ),
    Effect.orElseSucceed(() => false)
  );

export const stopAfterChange = (
  shell: Pick<Interface, "exec">,
  node: string,
  changed: () => boolean,
  stop: Effect.Effect<void, HostError>
) =>
  Effect.gen(function* settleFailure() {
    if (!changed() || (yield* nodeUp(shell, node))) {
      return yield* Effect.logError("STARTUP_FAILED_UNITS_LEFT_ALONE");
    }

    return yield* stop.pipe(
      Effect.matchEffect({
        onFailure: (error) => Effect.logError("STARTUP_CLEANUP_FAILED", error),
        onSuccess: () => Effect.void,
      })
    );
  });
