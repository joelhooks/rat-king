import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, people, seeded } from "./fixture.ts";

const exitCode = () => {
  const code = process.exitCode;
  process.exitCode = undefined;

  return code;
};

it.live.prop(
  "ratking send --record refuses a desk record without --encrypt before any envelope, and seals it with --encrypt",
  [Schema.Boolean, Schema.String],
  ([encrypt, text]) =>
    Effect.gen(function* boundary() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const who = yield* people;
      const mailbox = fakeMailbox([]);
      const state = yield* fs.makeTempDirectoryScoped();
      const wiring = harness(state, mailbox.http, [], { secrets: seeded(who) });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const recordFile = path.join(state, "update.json");

      yield* fs.writeFileString(
        recordFile,
        JSON.stringify({
          itemId: "sample-001",
          project: "example",
          state: "resolved",
          text,
        })
      );

      const out = captured();
      exitCode();

      yield* runRatking([
        "send",
        "--to",
        "peer",
        "--record",
        recordFile,
        "--type",
        "sh.mschf.ratking.desk.update",
        ...(encrypt ? ["--encrypt"] : []),
        "--as",
        "tester",
      ]).pipe(
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );

      const code = exitCode();
      const shown = [...out.stdout, ...out.stderr].join("\n");

      if (encrypt) {
        expect(code ?? 0).toBe(0);
        expect(mailbox.sends.length).toBeGreaterThan(0);
      } else {
        expect(code).toBe(2);
        expect(shown).toContain("DeskRecordNeedsEncrypt");
        expect(mailbox.sends).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 120_000 }
);
