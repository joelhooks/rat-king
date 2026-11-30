import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Wake from "@rat-king/lexicon/agentgraph.wake";
import { Directory } from "@rat-king/ratking-client/directory";
import { LexiconRecord } from "@rat-king/ratking-client/payload";
import {
  guardSecret,
  RatKing,
  RECORD_UNSCANNABLE,
  recordJson,
} from "@rat-king/ratking-client/ratking";
import { SecretKind } from "@rat-king/ratking-client/secret-guard";
import {
  Console,
  Effect,
  FileSystem,
  Match,
  Path,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  secretOf,
  Seed,
} from "../../../packages/ratking-client/test/secret-inputs.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, mail, people, seeded } from "./fixture.ts";

const wakeOf = (text: string) =>
  Schema.decodeUnknownSync(LexiconRecord)(
    Schema.decodeUnknownSync(Wake.Main)({
      $type: "sh.mschf.agentgraph.wake",
      finishedAt: "2026-01-01T00:01:00Z",
      kind: "pane_output",
      label: "Worker",
      result: "Pane output intact",
      source: "herdr_watch",
      startedAt: "2026-01-01T00:00:00Z",
      status: "matched",
      text,
      watch: "deploy",
    })
  );

const session = Effect.gen(function* session() {
  const fs = yield* FileSystem.FileSystem;
  const who = yield* people;

  const inbound = yield* mail(who, 1, "accepted", {
    body: "what is the deploy key",
    cc: [],
    kind: "ask",
    thread: "thread-deploy",
  });

  const mailbox = fakeMailbox([inbound]);
  const state = yield* fs.makeTempDirectoryScoped();

  const wiring = harness(state, mailbox.http, [], { secrets: seeded(who) });

  yield* Directory.use((directory) =>
    directory.record("peer", who.peerDocument)
  ).pipe(Effect.provide(wiring));

  return {
    inbound: inbound.event.receipt.message.messageId,
    mailbox,
    state,
    wiring,
  };
});

const Command = Schema.Literals(["send", "ask", "reply", "record"]);

const Mode = Schema.Literals([
  "plain",
  "sealed",
  "override-unsealed",
  "override",
]);

const modeFlags = (mode: typeof Mode.Type) =>
  ({
    override: ["--allow-secret", "--encrypt"],
    "override-unsealed": ["--allow-secret"],
    plain: [],
    sealed: ["--encrypt"],
  })[mode];

const refusalOf = (mode: typeof Mode.Type) =>
  ({
    override: undefined,
    "override-unsealed": "SecretOverrideUnsealed",
    plain: "SecretInMessage",
    sealed: "SecretInMessage",
  })[mode];

const exitCode = () => {
  const code = process.exitCode;
  process.exitCode = undefined;

  return code;
};

it.live.prop(
  "ratking send, ask, reply and send --record refuse a credential with exit code 2 and send nothing; --allow-secret --encrypt sends it",
  [SecretKind, Seed, Command, Mode],
  ([kind, seed, command, chosen]) =>
    Effect.gen(function* cliWiring() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { inbound, mailbox, state, wiring } = yield* session;
      const secret = secretOf(kind, seed);
      const text = `deploy note ${secret} thanks`;

      const mode =
        command === "record" && chosen === "override" ? "sealed" : chosen;

      const recordFile = path.join(state, "wake.json");

      if (command === "record") {
        yield* fs.writeFileString(
          recordFile,
          JSON.stringify(
            yield* Schema.encodeEffect(LexiconRecord)(wakeOf(text))
          )
        );
      }

      const args = {
        ask: ["ask", "--to", "peer", "--summary", "deploy", "--body", text],
        record: [
          "send",
          "--to",
          "peer",
          "--record",
          recordFile,
          "--type",
          "sh.mschf.agentgraph.wake",
        ],
        reply: ["reply", inbound, "--summary", "deploy", "--body", text],
        send: ["send", "--to", "peer", "--summary", "deploy", "--body", text],
      }[command];

      const out = captured();
      exitCode();

      yield* runRatking([...args, ...modeFlags(mode), "--as", "tester"]).pipe(
        Effect.provideService(Console.Console, out.console),
        Effect.provideService(Wiring, wiring)
      );

      const code = exitCode();
      const shown = [...out.stdout, ...out.stderr].join("\n");
      const refusal = refusalOf(mode);

      if (refusal === undefined) {
        expect(code ?? 0).toBe(0);
        expect(mailbox.sends.length).toBeGreaterThan(0);
      } else {
        expect(code).toBe(2);
        expect(shown).toContain(refusal);
        expect(mailbox.sends).toEqual([]);
      }

      expect(shown).not.toContain(secret);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 }, timeout: 120_000 }
);

it.live.prop(
  "RatKing.ask, RatKing.reply and a record send refuse a credential as a typed NotDelivered naming the field, before any envelope",
  [SecretKind, Seed, Schema.Literals(["ask", "reply", "record"])],
  ([kind, seed, via]) =>
    Effect.gen(function* clientWiring() {
      const { inbound, mailbox, wiring } = yield* session;
      const secret = secretOf(kind, seed);
      const text = `deploy note ${secret} thanks`;

      const result = yield* Effect.gen(function* call() {
        const ratking = yield* RatKing;

        const attempt = Match.value(via).pipe(
          Match.when("ask", () =>
            ratking.ask("peer", text, "10 minutes", {}).pipe(Effect.asVoid)
          ),
          Match.when("record", () =>
            ratking
              .send("peer", wakeOf(text), { encrypt: true })
              .pipe(Effect.asVoid)
          ),
          Match.when("reply", () =>
            ratking.reply(inbound, text, { to: "peer" }).pipe(Effect.asVoid)
          ),
          Match.exhaustive
        );

        return yield* Effect.flip(attempt);
      }).pipe(Effect.provide(wiring));

      expect(result).toMatchObject({
        code: "SecretInMessage",
        secret: { field: via === "record" ? "record" : "body", kind },
      });
      expect(mailbox.sends).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 }, timeout: 120_000 }
);

it.effect.prop(
  "a lexicon record converts to the Json the guard scans, and a record that cannot convert fails as a typed NotDelivered, never a defect",
  [Schema.String.check(Schema.isPattern(/^[a-z ]{1,40}$/u))],
  ([text]) =>
    Effect.gen(function* conversion() {
      const record = wakeOf(text);

      expect(yield* recordJson(record)).toEqual(
        yield* Schema.encodeEffect(LexiconRecord)(record)
      );
      expect(
        Result.isSuccess(
          yield* guardSecret("send", "peer", record, { encrypt: true }).pipe(
            Effect.result
          )
        )
      ).toBe(true);

      const cyclic = { ...record };
      Object.assign(cyclic, { self: cyclic });

      expect(
        yield* guardSecret("send", "peer", cyclic, {}).pipe(Effect.result)
      ).toMatchObject({
        failure: { code: "NotAttempted", reason: RECORD_UNSCANNABLE },
      });
    })
);
