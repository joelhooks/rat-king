import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ProofMode, ProofStep } from "@rat-king/ratking-client/client-proof";
import { Deferred, Effect, Exit, Fiber, FileSystem, Schema } from "effect";
import { describe, expect } from "vitest";

import {
  exitCodeOf,
  proofNames,
  proofState,
  receiptOfExit,
} from "../src/client-proof.ts";
import type { ProofRun } from "../src/client-proof.ts";

const Ending = Schema.Literals(["interrupt", "defect"]);

const Signal = Schema.UndefinedOr(Schema.Literals(["SIGTERM", "SIGINT"]));

const tree = "c".repeat(40);

const context = {
  dirty: false,
  host: "host-a",
  nonce: "0123456789abcdef",
  root: "/proof",
  tree,
};

const beforeMint = new Set(["import", "health"]);

describe("client-proof receipts for a run that never returned", () => {
  it.prop(
    "an interrupted or crashed run still yields a failing receipt that names the step, the names it owed and no leak proof",
    [
      Ending,
      Schema.UndefinedOr(ProofStep),
      Signal,
      Schema.Boolean,
      ProofMode,
      Schema.String,
    ],
    ([ending, step, signal, known, mode, message]) => {
      const run: ProofRun = { trace: {} };

      if (step !== undefined) {
        run.trace.step = step;
      }

      if (signal !== undefined) {
        run.signal = signal;
      }

      if (known) {
        run.context = context;
      }

      const exit =
        ending === "interrupt"
          ? Exit.interrupt()
          : Exit.die(new Error(message.repeat(60)));

      const receipt = receiptOfExit(exit, run, mode, 1234);
      const at = step ?? "import";
      const owed = step !== undefined && !beforeMint.has(step);

      expect(receipt.verdict).toBe("fail");
      expect(receipt.leakProof).toBe(false);
      expect(exitCodeOf(receipt)).toBe(1);
      expect(receipt.failure?.step).toBe(at);
      expect(receipt.failure?.class).toBe(
        ending === "interrupt" || owed ? "proof" : "build"
      );
      expect(
        new TextEncoder().encode(receipt.failure?.detail ?? "").length
      ).toBeLessThanOrEqual(300);
      expect(receipt.dirty).toBe(known ? context.dirty : true);
      expect(receipt.tree).toBe(known ? tree : "");

      const names = proofNames(context.host, context.tree, context.nonce);

      expect(receipt.names).toEqual(
        known && owed ? [names.sender, names.receiver] : undefined
      );

      if (ending === "interrupt" && signal !== undefined) {
        expect(receipt.failure?.detail).toContain(signal);
      }
    }
  );

  it.effect(
    "the proof state directory is removed when the run dies or is interrupted",
    () =>
      Effect.gen(function* removed() {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* fs.makeTempFileScoped();

        yield* fs.writeFileString(host, "{}");

        for (const ending of Ending.literals) {
          const seen = yield* Deferred.make<string>();

          const fiber = yield* proofState(host).pipe(
            Effect.tap(({ state }) => Deferred.succeed(seen, state)),
            Effect.andThen(
              ending === "defect"
                ? Effect.die(new Error("step crashed"))
                : Effect.never
            ),
            Effect.scoped,
            Effect.forkChild
          );

          const state = yield* Deferred.await(seen);

          expect(yield* fs.readFileString(`${state}/directory.json`)).toBe(
            "{}"
          );

          yield* ending === "interrupt"
            ? Fiber.interrupt(fiber)
            : Effect.asVoid(Fiber.await(fiber));

          expect(yield* fs.exists(state)).toBe(false);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
});
