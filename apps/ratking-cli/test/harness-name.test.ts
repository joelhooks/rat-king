import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Identity, ownIdentity, prepare } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { AgentName, secretName } from "@rat-king/ratking-client/name";
import { SecretError, SecretStore } from "@rat-king/ratking-client/secrets";
import {
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Redacted,
  Schema,
} from "effect";
import { expect } from "vitest";

import { document } from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { derivedHarnessName, detectHarness } from "../src/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import {
  captured,
  ENDPOINT,
  fakeMailbox,
  mail,
  people,
  SERVICE,
} from "./fixture.ts";
import type { Mail } from "./fixture.ts";

const Session = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,36}$/u));

const Project = Schema.String.check(
  Schema.isPattern(/^[a-z]{1,24}$/u),
  Schema.makeFilter((project) => project !== "off")
);

const Kind = Schema.Literals(["claude", "codex", "opencode", "grok", "pi"]);

const SloatOrder = [
  ["CLAUDE_CODE_SESSION_ID", "claude"],
  ["CODEX_THREAD_ID", "codex"],
  ["CODEX_SESSION_ID", "codex"],
  ["OPENCODE_SESSION_ID", "opencode"],
  ["GROK_SESSION_ID", "grok"],
] as const;

const configOf = (vars: Readonly<Record<string, string>>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(vars));

const PiCase = Schema.Literals(["current", "child", "unstamped", "no-session"]);

it.effect.prop(
  "foreign markers win in order; only a mismatched Pi stamp plus a current Pi ID derives a Pi name",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 31, minimum: 0 })),
    Session,
    PiCase,
  ],
  ([mask, id, pi]) =>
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

      const stamp = {
        child: `${id}-parent`,
        current: id,
        "no-session": `${id}-parent`,
        unstamped: "",
      }[pi];

      const detected = yield* detectHarness().pipe(
        Effect.provide(
          configOf({
            ...vars,
            CLAUDECODE: "1",
            OPENCODE: "1",
            PI_SESSION_FILE: "/unused",
            PI_SESSION_ID: pi === "no-session" ? "" : id,
            RATKING_PI_SESSION: stamp,
          })
        )
      );

      const fromPi = pi === "child" ? { kind: "pi", session: id } : null;

      expect(detected).toEqual(
        first === undefined ? fromPi : { kind: first.kind, session: first.id }
      );
    })
);

it.effect.prop(
  "derived names keep the namespace, fit the row schema and distinguish sessions with a shared prefix",
  [Project, Kind, Session],
  ([project, kind, session]) =>
    Effect.gen(function* derive() {
      const first = yield* derivedHarnessName(`${project}/desk`, {
        kind,
        session,
      });

      const same = yield* derivedHarnessName(project, { kind, session });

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

const desk = "project/desk";

const other = "project/automation";

const didTemplate = "did:web:{agent}.agents.example.invalid";

const fixture = Effect.fn("OwnNames.fixture")(function* fixture(input: {
  readonly session: string;
  readonly inherited?: string;
  readonly failMint?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;

  const who = yield* people;

  const mails: Mail[] = [];

  const mailbox = fakeMailbox(mails);

  const inherited = input.inherited ?? desk;

  const secrets = new Map([
    [secretName(inherited), JSON.stringify(who.tester)],
    [secretName(other), JSON.stringify(who.other)],
    [secretName("operator"), JSON.stringify(who.tester)],
  ]);

  const added: string[] = [];

  const secretStore = SecretStore.of({
    add: (name, value) =>
      input.failMint === true
        ? Effect.fail(new SecretError({ reason: "fixture denied key writes" }))
        : Effect.sync(() => {
            added.push(name);

            secrets.set(name, Redacted.value(value));
          }),
    exists: (name) => Effect.sync(() => secrets.has(name)),
    lease: (name) => Effect.sync(() => Redacted.make(secrets.get(name) ?? "")),
  });

  const state = yield* fs.makeTempDirectoryScoped();

  const reserved = {
    [inherited]: { aliases: ["desk-alias"], did: who.tester.did },
    [other]: { did: who.other.did },
    operator: { did: who.tester.did },
  };

  const wiring = harness(state, mailbox.http, [], { reserved, secretStore });

  const config = `${state}/pi.json`;

  yield* fs.writeFileString(
    config,
    JSON.stringify({
      didTemplate,
      directory: `${state}/directory.json`,
      endpoint: ENDPOINT,
      reserved,
      serviceDid: SERVICE,
      state,
    })
  );

  yield* Directory.use((directory) =>
    directory.record("peer", who.peerDocument)
  ).pipe(Effect.provide(wiring));

  const run = (
    args: readonly string[],
    override: Readonly<Record<string, string>> = {}
  ) => {
    const out = captured();

    const vars = {
      CODEX_THREAD_ID: input.session,
      HOME: state,
      RATKING_CONFIG: config,
      RATKING_NAME: inherited,
      ...override,
    };

    return runRatking(args).pipe(
      Effect.provideService(Wiring, wiring),
      Effect.provideService(Console.Console, out.console),
      Effect.provide(configOf(vars)),
      Effect.as(out)
    );
  };

  const client = (own: typeof Identity.Type) =>
    Effect.gen(function* verifier() {
      const peer = yield* document(own);

      return yield* prepare({
        endpoint: ENDPOINT,
        own: yield* ownIdentity(who.peer),
        peers: [peer],
        serviceDid: SERVICE,
      });
    }).pipe(Effect.provide(wiring));

  return { added, client, mailbox, mails, run, secrets, who };
});

const Whoami = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.Struct({ held: Schema.Boolean }),
    name: AgentName,
    ok: Schema.Boolean,
  })
);

const encodeOutput = (out: ReturnType<typeof captured>) =>
  out.stdout.join("\n");

const reportText = (out: ReturnType<typeof captured>) =>
  [...out.stdout, ...out.stderr].join("\n");

const send = (body: string) => ["send", "--to", "peer", "--body", body];

const runs = { arbitrary: { runs: 6 }, timeout: 30_000 };

it.live.prop(
  "parallel first sends register one key, and both envelopes verify against that key",
  [Session],
  ([session]) =>
    Effect.gen(function* parallel() {
      const fx = yield* fixture({ session });

      const preview = yield* fx
        .run(["whoami", "--json"])
        .pipe(
          Effect.map(encodeOutput),
          Effect.flatMap(Schema.decodeEffect(Whoami))
        );

      expect(preview).toMatchObject({ key: { held: false }, ok: true });

      expect(fx.added).toEqual([]);

      yield* Effect.all(
        [fx.run(send("first fixture")), fx.run(send("second fixture"))],
        { concurrency: "unbounded" }
      );

      expect(fx.added).toEqual([secretName(preview.name)]);

      const own = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Identity)
      )(fx.secrets.get(secretName(preview.name)));

      const client = yield* fx.client(own);

      expect(fx.mailbox.sends).toHaveLength(2);

      for (const envelope of fx.mailbox.sends) {
        expect(envelope.aad.senderDid).toBe(own.did);

        yield* client.open(envelope);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "explicit desk and alias overrides are refused, but a distinct held key signs without mint",
  [Session, Schema.Boolean],
  ([session, viaAlias]) =>
    Effect.gen(function* override() {
      const fx = yield* fixture({ session });

      const refused = yield* fx.run([
        ...send("fixture"),
        "--as",
        viaAlias ? "desk-alias" : desk,
      ]);

      expect(reportText(refused)).toMatch(
        /this session signs as project\/codex-[0-9a-f]{20}/u
      );

      expect(fx.mailbox.sends).toHaveLength(0);

      yield* fx.run([...send("different key"), "--as", other]);

      expect(fx.mailbox.sends[0]?.aad.senderDid).toBe(fx.who.other.did);

      expect(fx.added).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "an unscoped name either supplies a valid namespace or sends with the held identity and one warning",
  [Project, Schema.Boolean, Session],
  ([label, invalidScope, session]) =>
    Effect.gen(function* unscoped() {
      const inherited = invalidScope ? `${label}_desk` : label;

      const fx = yield* fixture({ inherited, session });

      const result = yield* fx.run(send("unscoped fixture"));

      expect(fx.mailbox.sends).toHaveLength(1);

      if (invalidScope) {
        expect(
          result.stderr.filter((line) => line.includes("using inherited name"))
        ).toHaveLength(1);

        expect(fx.mailbox.sends[0]?.aad.senderDid).toBe(fx.who.tester.did);
      } else {
        expect(fx.mailbox.sends[0]?.aad.senderDid).toMatch(
          new RegExp(
            `^did:web:${label}\\.codex-[0-9a-f]{20}\\.agents\\.example\\.invalid$`,
            "u"
          )
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "peeks explain an unminted mailbox, then read replies under the new identity without acquiring or acking",
  [Session],
  ([session]) =>
    Effect.gen(function* peeks() {
      const fx = yield* fixture({ session });

      for (const args of [["inbox"], ["pending"], ["read", "fixture"]]) {
        const preview = yield* fx.run([...args, "--json"]);

        expect(encodeOutput(preview)).toContain('"identity":"not-yet-minted"');
      }

      expect(fx.mailbox.calls).toEqual([]);

      expect(fx.added).toEqual([]);

      const ask = yield* fx.run(["ask", "--to", "peer", "--body", "fixture"]);

      const name = yield* Schema.decodeUnknownEffect(AgentName)(
        yield* derivedHarnessName(desk, { kind: "codex", session })
      );

      expect(reportText(ask)).toContain(`Replies go to ${name}: ratking inbox`);

      const own = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Identity)
      )(fx.secrets.get(secretName(name)));

      const testerDocument = yield* document(own);

      const message = yield* mail(
        { ...fx.who, tester: own, testerDocument },
        1,
        "accepted",
        {
          body: "reply fixture",
          cc: [],
          kind: "message",
          to: name,
        }
      );

      fx.mails.push(message);

      const id = message.event.envelope.aad.messageId;

      const inbox = yield* fx.run(["inbox", "--json"]);

      const pending = yield* fx.run(["pending", "--json"]);

      const read = yield* fx.run(["read", id]);

      const reply = yield* fx.run(["reply", id, "--body", "response fixture"]);

      const hold = yield* fx.run(["inbox", "--hold"]);

      expect(reportText(inbox), reportText(inbox)).toContain("reply fixture");

      expect(encodeOutput(pending)).toContain('"asks":');

      expect(reportText(read)).toContain("reply fixture");

      expect(reportText(reply)).toContain(
        `Replies go to ${name}: ratking inbox`
      );

      expect(reportText(hold)).toContain("send-only harness name");

      expect(
        fx.mailbox.calls.filter(({ nsid }) =>
          /\.(?:acquireLease|ack)$/u.test(nsid)
        )
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "failed mint reports NoIdentity and never dispatches",
  [Session],
  ([session]) =>
    Effect.gen(function* failedMint() {
      const fx = yield* fixture({ failMint: true, session });

      const result = yield* fx.run([...send("must not dispatch"), "--json"]);

      expect(reportText(result)).toContain("NoIdentity");

      expect(reportText(result)).toContain("fixture denied key writes");

      expect(fx.mailbox.sends).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);

it.live.prop(
  "health and retire keep their operator routes; explicit desk signer checks precede work, including doctor probes",
  [Session],
  ([session]) =>
    Effect.gen(function* guards() {
      const fx = yield* fixture({ session });

      const health = yield* fx.run(["health", "peer", "--json"]);

      expect(encodeOutput(health)).toContain('"command":"health","ok":true');

      const retire = yield* fx
        .run(["retire", "--name", desk])
        .pipe(Effect.flip);

      expect(String(retire)).toContain("RAT_KING_ENDPOINT");

      const doctor = yield* fx.run(["doctor"]);

      expect(reportText(doctor)).toMatch(
        /no secret rat_king_fleet_agent_project\.codex-[0-9a-f]{20}_identity/u
      );

      for (const args of [["health", "peer"], ["retire"], ["doctor"]]) {
        const refused = yield* fx.run([...args, "--as", desk]);

        expect(reportText(refused)).toContain(`cannot use --as ${desk}`);
      }

      const t3Health = yield* fx.run(["health", "peer", "--as", desk], {
        T3CODE_THREAD_ID: "fixture-t3",
      });

      expect(reportText(t3Health)).toContain("cannot use operator authority");

      expect(fx.added).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  runs
);
