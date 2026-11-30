import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { Inbox, NotDelivered } from "@rat-king/ratking-client/ratking";
import { SecretField, SecretKind } from "@rat-king/ratking-client/secret-guard";
import { Console, Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { runAction } from "../../../packages/pi-ratking/src/tool.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  secretOf,
  Seed,
} from "../../../packages/ratking-client/test/secret-inputs.ts";
import { faulted, promptText } from "../src/faults.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, people, seeded } from "./fixture.ts";

const Mode = Schema.Literals([
  "plain",
  "sealed",
  "override-unsealed",
  "override",
]);

const Where = Schema.Literals(["message", "summary", "attachment"]);

const flags = (mode: typeof Mode.Type) =>
  ({
    override: { allowSecret: true, encrypt: true },
    "override-unsealed": { allowSecret: true, encrypt: false },
    plain: { allowSecret: false, encrypt: false },
    sealed: { allowSecret: false, encrypt: true },
  })[mode];

const expected = (mode: typeof Mode.Type) =>
  ({
    override: undefined,
    "override-unsealed": "SecretOverrideUnsealed",
    plain: "SecretInMessage",
    sealed: "SecretInMessage",
  })[mode];

it.live.prop(
  "the pi tool and the ratking CLI refuse a credential plainly before sending, and the override sends only sealed",
  [SecretKind, Seed, Where, Mode, Schema.Literals(["tool", "cli"])],
  ([kind, seed, where, mode, surface]) =>
    Effect.gen(function* surfaces() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const mailbox = fakeMailbox([]);
      const secret = secretOf(kind, seed);
      const text = `deploy note ${secret} thanks`;
      const { allowSecret, encrypt } = flags(mode);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secrets: seeded(who) }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const shown =
        surface === "tool"
          ? yield* Inbox.use((inbox) => inbox.attach("tester")).pipe(
              Effect.andThen(
                runAction("ratking", "10 minutes", {
                  action: "send",
                  allowSecret,
                  attachments:
                    where === "attachment"
                      ? [{ content: text, name: "env.txt", type: "file" }]
                      : [],
                  encrypt,
                  message: where === "message" ? text : "see below",
                  summary: where === "summary" ? text : "deploy note",
                  to: "peer",
                })
              ),
              Effect.map((result) => ({
                failed: result.isError,
                text: result.text,
              })),
              Effect.provide(wiring)
            )
          : yield* Effect.gen(function* cli() {
              const out = captured();

              yield* runRatking([
                "send",
                "--as",
                "tester",
                "--to",
                "peer",
                "--summary",
                where === "summary" ? text : "deploy note",
                "--body",
                where === "summary" ? "see summary" : text,
                ...(allowSecret ? ["--allow-secret"] : []),
                ...(encrypt ? ["--encrypt"] : []),
              ]).pipe(
                Effect.provideService(Console.Console, out.console),
                Effect.provideService(Wiring, wiring)
              );

              const all = [...out.stdout, ...out.stderr].join("\n");

              return { failed: mailbox.sends.length === 0, text: all };
            });

      const code = expected(mode);

      if (code === undefined) {
        expect(shown.failed).toBe(false);
        expect(mailbox.sends).toHaveLength(1);
      } else {
        expect(shown.failed).toBe(true);
        expect(shown.text).toContain(code);
        expect(mailbox.sends).toEqual([]);
      }

      expect(shown.text).not.toContain(secret);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 }, timeout: 120_000 }
);

it.prop(
  "a CLI secret refusal names the field and kind and gives the reference fix and the sealed override",
  [SecretKind, SecretField],
  ([kind, field]) => {
    const { code, prompt } = faulted(
      new NotDelivered({
        code: "SecretInMessage",
        reason: "refused",
        secret: { field, kind },
      }),
      { as: "tester", to: "peer" }
    );

    const text = promptText(prompt);

    expect(code).toBe(2);
    expect(prompt.tag).toBe("SecretInMessage");
    expect(prompt.why).toContain(kind);
    expect(prompt.why).toContain(field);
    expect(text).toContain("sc fetch");
    expect(prompt.fix).toContain("--allow-secret --encrypt");
  }
);
