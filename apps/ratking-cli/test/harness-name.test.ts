import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { AgentName, secretName } from "@rat-king/ratking-client/name";
import {
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Option,
  Schema,
} from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { derivedHarnessName, detectHarness } from "../src/harness.ts";
import { runRatking } from "../src/main.ts";
import { resolveName, Wiring } from "../src/session.ts";
import { captured, fakeMailbox, people } from "./fixture.ts";

const Session = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,36}$/u));

const Project = Schema.String.check(Schema.isPattern(/^[a-z]{1,24}$/u));

const Kind = Schema.Literals(["claude", "codex", "opencode", "grok", "pi"]);

const SloatOrder = [
  ["CLAUDE_CODE_SESSION_ID", "claude"],
  ["CODEX_THREAD_ID", "codex"],
  ["CODEX_SESSION_ID", "codex"],
  ["OPENCODE_SESSION_ID", "opencode"],
  ["GROK_SESSION_ID", "grok"],
  ["PI_SESSION_ID", "pi"],
] as const;

const configOf = (vars: Readonly<Record<string, string>>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(vars));

it.effect.prop(
  "specific session markers win in fixed order; blank or absent markers do not claim a harness",
  [Schema.Int.check(Schema.isBetween({ maximum: 63, minimum: 0 })), Session],
  ([mask, id]) =>
    Effect.gen(function* detect() {
      const active = SloatOrder.map(([key, kind], i) => ({
        id: `${id}-${i}`,
        key,
        kind,
        present: Math.floor(mask / 2 ** i) % 2 === 1,
      }));

      const first = active.find((source) => source.present);

      const vars = Object.fromEntries(
        active.map((source) => [
          source.key,
          source.present ? ` ${source.id} ` : " ",
        ])
      );

      const detected = yield* detectHarness("project/desk").pipe(
        Effect.provide(configOf({ ...vars, CLAUDECODE: "1", OPENCODE: "1" }))
      );

      expect(detected).toEqual(
        first === undefined ? null : { kind: first.kind, session: first.id }
      );
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "names retain the project, fit the row schema, and distinguish sessions even when their prefixes match",
  [Project, Kind, Session],
  ([project, kind, session]) =>
    Effect.gen(function* derive() {
      const first = yield* derivedHarnessName(`${project}/desk`, {
        kind,
        session,
      });

      const same = yield* derivedHarnessName(`${project}/other`, {
        kind,
        session,
      });

      const next = yield* derivedHarnessName(`${project}/desk`, {
        kind,
        session: `${session}-next`,
      });

      expect(Schema.is(AgentName)(first)).toBe(true);
      expect(first).toMatch(
        new RegExp(`^${project}/${kind}-[0-9a-f]{20}$`, "u")
      );
      expect(first).toBe(same);
      expect(first).not.toBe(next);
    })
);

const PiCase = Schema.Literals([
  "desk",
  "recorded",
  "fork",
  "missing",
  "malformed",
  "wrong-session",
  "explicit",
  "successor",
]);

const piNameEntry = (session: string, name: string) =>
  JSON.stringify({
    customType: "ratking.name",
    data: { name, session, source: "forked" },
    type: "custom",
  });

it.effect.prop(
  "saved Pi uses the latest own fork entry; regular, invalid and separately named Pi sessions keep the launcher behavior",
  [Session, PiCase],
  ([session, mode]) =>
    Effect.gen(function* pi() {
      const fs = yield* FileSystem.FileSystem;

      const folder = yield* fs.makeTempDirectoryScoped();

      const file = `${folder}/pi.jsonl`;

      const parent = `${folder}/parent.jsonl`;

      const vars = {
        MUSTER_AGENT: "desk",
        MUSTER_PROJECT_SLUG: "project",
        PI_SESSION_FILE: file,
        PI_SESSION_ID: session,
        RATKING_SUCCEEDS: mode === "successor" ? `${session}-parent` : "",
      };

      const header = JSON.stringify({
        id: mode === "wrong-session" ? `${session}-other` : session,
        parentSession: mode === "desk" ? undefined : parent,
        type: "session",
      });

      if (mode === "successor") {
        yield* fs.writeFileString(
          parent,
          `${JSON.stringify({ id: `${session}-parent`, type: "session" })}\n`
        );
      }

      if (mode !== "missing") {
        const lines = [
          header,
          piNameEntry(`${session}-parent`, "project/desk"),
          ...(mode === "recorded"
            ? [
                piNameEntry(session, "project/older"),
                piNameEntry(session, "project/latest"),
                piNameEntry(`${session}-other`, "project/wrong"),
              ]
            : []),
          ...(mode === "malformed" ? ["{broken"] : []),
        ];

        yield* fs.writeFileString(file, `${lines.join("\n")}\n`);
      }

      const inherited =
        mode === "explicit" ? "project/own-fork" : "project/desk";

      const secrets = new Map<string, string>();

      const actual = yield* resolveName(Option.none(), "send").pipe(
        Effect.provide([
          harness(folder, fakeMailbox([]).http, [], { secrets }),
          configOf({ ...vars, RATKING_NAME: inherited }),
        ])
      );

      if (mode === "fork") {
        expect(actual).toMatch(/^project\/pi-[0-9a-f]{20}$/u);
        expect([...secrets.keys()]).toEqual([secretName(actual)]);
      } else {
        expect(actual).toBe(mode === "recorded" ? "project/latest" : inherited);
        expect(secrets.size).toBe(0);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 32 } }
);

const Whoami = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.Struct({ held: Schema.Boolean }),
    name: AgentName,
    ok: Schema.Boolean,
  })
);

it.live.prop(
  "whoami previews, the first send mints, desk and alias overrides are refused, and an explicit distinct held key still signs",
  [Session, Schema.Boolean],
  ([session, viaAlias]) =>
    Effect.gen(function* send() {
      const fs = yield* FileSystem.FileSystem;

      const who = yield* people;

      const mailbox = fakeMailbox([]);

      const desk = "project/desk";

      const other = "project/automation";

      const secrets = new Map([
        [secretName(desk), JSON.stringify(who.tester)],
        [secretName(other), JSON.stringify(who.other)],
      ]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        {
          reserved: {
            [desk]: { aliases: ["desk-alias"], did: who.tester.did },
            [other]: { did: who.other.did },
          },
          secrets,
        }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const run = (args: readonly string[]) => {
        const out = captured();

        return runRatking([...args, "--json"]).pipe(
          Effect.provideService(Wiring, wiring),
          Effect.provideService(Console.Console, out.console),
          Effect.provide(
            configOf({ CODEX_THREAD_ID: session, RATKING_NAME: desk })
          ),
          Effect.as(out)
        );
      };

      const show = () =>
        run(["whoami"]).pipe(
          Effect.flatMap(({ stdout }) =>
            Schema.decodeEffect(Whoami)(stdout.join("\n"))
          )
        );

      const preview = yield* show();

      expect(preview).toMatchObject({ key: { held: false }, ok: true });
      expect(preview.name).toMatch(/^project\/codex-[0-9a-f]{20}$/u);
      expect(secrets.size).toBe(2);

      const message = ["send", "--to", "peer", "--body", "fixture"];

      const refused = yield* run([
        ...message,
        "--as",
        viaAlias ? "desk-alias" : desk,
      ]);

      expect([...refused.stdout, ...refused.stderr].join("\n")).toContain(
        `this session signs as ${preview.name}`
      );
      expect(mailbox.sends).toHaveLength(0);
      expect(secrets.size).toBe(2);

      yield* run(message);

      expect(mailbox.sends[0]?.aad.senderDid).toBe(
        `did:web:${preview.name.replace("/", ".")}.agents.example.invalid`
      );
      expect(secrets.has(secretName(preview.name))).toBe(true);
      expect(yield* show()).toMatchObject({
        key: { held: true },
        name: preview.name,
        ok: true,
      });

      const minted = secrets.get(secretName(preview.name));

      yield* run(message);
      yield* run([...message, "--as", other]);

      expect(secrets.get(secretName(preview.name))).toBe(minted);
      expect(mailbox.sends.map((sent) => sent.aad.senderDid)).toEqual([
        `did:web:${preview.name.replace("/", ".")}.agents.example.invalid`,
        `did:web:${preview.name.replace("/", ".")}.agents.example.invalid`,
        who.other.did,
      ]);

      const hold = yield* run(["inbox", "--hold"]);

      expect([...hold.stdout, ...hold.stderr].join("\n")).toContain(
        "send-only harness name"
      );
      expect(
        mailbox.calls.filter(({ nsid }) => nsid.endsWith(".acquireLease"))
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 30_000 }
);
