import { it } from "@effect/vitest";
import { Arbitrary, Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import { makeFakeShell } from "../src/fake-shell.ts";
import type { Interface } from "../src/host-shell.ts";
import {
  reconcileUnit,
  renderUnit,
  RestartCause,
  unitPath,
} from "../src/systemd.ts";
import type { UnitProps } from "../src/systemd.ts";

const home = "/home/example";

const service = (command: string, fingerprint: string): UnitProps => ({
  home,
  name: "rat-king-example.service",
  restartOn: [fingerprint],
  scope: "user",
  sections: [
    { lines: [["ExecStart", command]], name: "Service" },
    { lines: [["WantedBy", "default.target"]], name: "Install" },
  ],
});

const Change = Schema.Struct({
  fingerprint: Schema.Boolean,
  reloadPending: Schema.Boolean,
  text: Schema.Boolean,
});

it.effect.prop(
  "every restart a reconcile issues carries exactly the causes that changed, and an unchanged unit is never restarted",
  { change: Arbitrary.schema(Change) },
  ({ change }) =>
    Effect.gen(function* causeTest() {
      const fake = yield* makeFakeShell();
      const restarts: (readonly string[] | undefined)[] = [];

      const recording: Interface = {
        ...fake.shell,
        exec: (argv, diagnostics) =>
          Effect.gen(function* recordCause() {
            if (argv.includes("restart")) {
              restarts.push(
                Option.getOrUndefined(yield* Effect.serviceOption(RestartCause))
              );
            }

            return yield* fake.shell.exec(argv, diagnostics);
          }),
      };

      const before = yield* reconcileUnit(
        recording,
        service("/bin/example-a", "fingerprint-a"),
        undefined,
        false
      );

      const next = service(
        change.text ? "/bin/example-b" : "/bin/example-a",
        change.fingerprint ? "fingerprint-b" : "fingerprint-a"
      );

      if (change.reloadPending) {
        yield* fake.shell.write({
          bytes: new TextEncoder().encode(renderUnit(next)),
          mode: 0o644,
          path: unitPath(next),
        });
      }

      restarts.length = 0;
      yield* reconcileUnit(recording, next, before, false);

      const expected = [
        ...(change.text ? ["unit text"] : []),
        ...(change.fingerprint ? ["restartOn fingerprints"] : []),
        ...(change.reloadPending && change.text ? ["daemon reload"] : []),
      ];

      expect(restarts).toEqual(expected.length === 0 ? [] : [expected]);
    })
);

it.effect(
  "a unit whose file matches its record but awaits a daemon reload restarts with the reload as its only cause",
  () =>
    Effect.gen(function* reloadOnly() {
      const fake = yield* makeFakeShell();
      const restarts: (readonly string[] | undefined)[] = [];

      const recording: Interface = {
        ...fake.shell,
        exec: (argv, diagnostics) =>
          Effect.gen(function* recordCause() {
            if (argv.includes("restart")) {
              restarts.push(
                Option.getOrUndefined(yield* Effect.serviceOption(RestartCause))
              );
            }

            return yield* fake.shell.exec(argv, diagnostics);
          }),
      };

      const unit = service("/bin/example-a", "fingerprint-a");
      const before = yield* reconcileUnit(recording, unit, undefined, false);
      const other = service("/bin/example-b", "fingerprint-a");

      const writeText = (props: UnitProps) =>
        fake.shell.write({
          bytes: new TextEncoder().encode(renderUnit(props)),
          mode: 0o644,
          path: unitPath(props),
        });

      yield* writeText(other);
      yield* fake.shell.exec(["systemctl", "--user", "daemon-reload"]);
      yield* writeText(unit);

      restarts.length = 0;
      yield* reconcileUnit(recording, unit, before, false);

      expect(restarts).toEqual([["daemon reload"]]);
    })
);
