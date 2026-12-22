import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { readReceipts } from "@rat-king/ratking-client/receipt-ledger";
import { Console, Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, people, seeded } from "./fixture.ts";

const MODE = 0o1000;

it.live.prop(
  "the sent record is 0600 in a 0700 directory after the first send, even when the directory already existed loose",
  [Schema.Boolean, Schema.Boolean],
  ([loose, encrypt]) =>
    Effect.gen(function* private_() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;
      const dir = `${state}/sent`;

      if (loose) {
        yield* fs.makeDirectory(dir, { mode: 0o755 });
        yield* fs.chmod(dir, 0o755);
        yield* fs.writeFileString(`${dir}/tester.jsonl`, "", { mode: 0o644 });
        yield* fs.chmod(`${dir}/tester.jsonl`, 0o644);
      }

      const wiring = harness(state, fakeMailbox([]).http, [], {
        reserved: { other: { aliases: ["alias"], did: who.other.did } },
        secrets: seeded(who),
      });

      yield* Directory.use((directory) =>
        directory
          .record("peer", who.peerDocument)
          .pipe(Effect.andThen(directory.record("other", who.otherDocument)))
      ).pipe(Effect.provide(wiring));

      yield* runRatking([
        "send",
        "--as",
        "tester",
        "--to",
        "peer",
        "--cc",
        "other",
        "--summary",
        "private summary",
        "--body",
        "secret body",
        ...(encrypt ? ["--encrypt"] : []),
      ]).pipe(
        Effect.provideService(Console.Console, captured().console),
        Effect.provideService(Wiring, wiring)
      );

      const file = `${dir}/tester.jsonl`;

      expect((yield* fs.stat(file)).mode % MODE).toBe(0o600);
      expect((yield* fs.stat(dir)).mode % MODE).toBe(0o700);
      expect(yield* fs.readFileString(file)).toContain("secret body");

      const receipts = yield* readReceipts(state, { from: "tester" });
      expect(receipts.map((row) => row.to).toSorted()).toEqual([
        "other",
        "peer",
      ]);
      const [segment] = yield* fs.readDirectory(`${state}/receipts`);
      const ledger = yield* fs.readFileString(`${state}/receipts/${segment}`);
      const split = ledger.indexOf("\n") + 1;
      yield* fs.writeFileString(
        `${state}/receipts/${segment}`,
        `${ledger.slice(0, split)}bad\n${ledger.slice(split)}torn`
      );
      const output = captured();

      yield* runRatking([
        "sent",
        "--as",
        "tester",
        "--since",
        "2000-01-01T00:00:00Z",
        "--to",
        "alias",
        "--json",
      ]).pipe(
        Effect.provideService(Console.Console, output.console),
        Effect.provideService(Wiring, wiring)
      );

      const result = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json)
      )(output.stdout[0] ?? "");

      expect(result).toEqual({
        command: "sent",
        from: "tester",
        ok: true,
        receipts: receipts.filter((row) => row.to === "other"),
        skipped: 2,
      });

      expect(ledger).not.toContain("secret body");
      expect(ledger).not.toContain("private summary");
      expect(ledger).not.toMatch(/body|ciphertext|attachments|summary/iu);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);
