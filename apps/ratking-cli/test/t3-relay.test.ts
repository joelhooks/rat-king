import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { MailboxClientError } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { didFor, secretName } from "@rat-king/ratking-client/name";
import { transient } from "@rat-king/ratking-client/ratking";
import { SecretError, SecretStore } from "@rat-king/ratking-client/secrets";
import { T3_RELAY_RENDER } from "@rat-king/ratking-client/t3-enrollment";
import type { EnrollmentValue } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  Clock,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { cliLogger, command as registered, runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { Cwd, operatorInThread, signsAs } from "../src/t3.ts";
import {
  captured,
  fakeMailbox,
  mail,
  people,
  peopleFor,
  seeded,
} from "./fixture.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u));

const Tail = Schema.String.check(
  Schema.isPattern(/^-[0-9a-f]{4}-[0-9a-f]{12}$/u)
);

const Slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,10}$/u));

const Document = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optionalKey(
      Schema.Struct({
        desk: Schema.optionalKey(Schema.String),
        fix: Schema.String,
        tag: Schema.String,
        why: Schema.String,
      })
    ),
    key: Schema.optionalKey(Schema.Struct({ held: Schema.Boolean })),
    name: Schema.optionalKey(Schema.String),
    ok: Schema.Boolean,
  })
);

const WRITES = [
  ".acquireLease",
  ".renewLease",
  ".releaseLease",
  ".deliver",
  ".ack",
  ".send",
];

const exitCode = Effect.sync(() => {
  const { exitCode: code } = process;
  process.exitCode = undefined;

  return code;
});

const seats = (home: string) => `${home}/.local/state/rats-nest/t3-seats`;

const letters = (home: string) =>
  `${home}/.local/state/rats-nest/t3-dead-letters`;

const readDeadLetter = Effect.fn("Test.readDeadLetter")(
  function* readDeadLetter(home: string) {
    const fs = yield* FileSystem.FileSystem;

    const folder = letters(home);

    const files = yield* fs.readDirectory(folder);

    expect(files).toHaveLength(1);

    expect((yield* fs.stat(folder)).mode % 0o1000).toBe(0o700);

    const file = `${folder}/${files[0]}`;

    expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o600);

    return yield* fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Json)))
      );
  }
);

const checkout = Effect.fn("Test.checkout")(function* checkout(slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${yield* fs.makeTempDirectoryScoped()}/${slug}`;

  yield* fs.makeDirectory(`${root}/.git`, { recursive: true });

  return root;
});

const writeSeat = Effect.fn("Test.writeSeat")(function* writeSeat(
  folder: string,
  thread: string,
  record: EnrollmentValue
) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
  yield* fs.chmod(folder, 0o700);
  yield* fs.writeFileString(
    `${folder}/${thread}.json`,
    JSON.stringify(record),
    { mode: 0o600 }
  );
});

const invoke = (
  wiring: ReturnType<typeof harness>,
  env: Readonly<Record<string, string>>,
  cwd: string,
  args: readonly string[]
) => {
  const output = captured();

  return runRatking(args).pipe(
    Effect.provide(cliLogger),
    Effect.provideService(Console.Console, output.console),
    Effect.provideService(Wiring, wiring),
    Effect.provideService(Cwd, cwd),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.as(output)
  );
};

const pendingText = (name: string, count: number) =>
  `🐀 T3 ${name} · ${count} unread held for this thread · read with: ratking inbox`;

const Command = Schema.Literals([
  "whoami",
  "doctor",
  "inbox",
  "send",
  "reply",
  "ask",
]);

const argsFor = (command: typeof Command.Type, id: string) =>
  ({
    ask: ["ask", "--to", "peer", "--body", "q"],
    doctor: ["doctor"],
    inbox: ["inbox"],
    reply: ["reply", "--only-sender", "--body", "r", id],
    send: ["send", "--to", "peer", "--body", "s"],
    whoami: ["whoami"],
  })[command];

it("fences every registered operator command in T3", () => {
  const agentCommands = new Set([
    "ask",
    "ask-status",
    "attention",
    "delivery",
    "dismiss",
    "doctor",
    "envelope",
    "filter",
    "inbox",
    "pending",
    "read",
    "reply",
    "role",
    "send",
    "sent",
    "standing",
    "thread",
    "whoami",
  ]);

  for (const command of registered.subcommands.flatMap(
    (group) => group.commands
  )) {
    expect(operatorInThread([command.name]), command.name).toBe(
      !agentCommands.has(command.name)
    );
  }
});

it.effect.prop(
  "every command in a T3 thread refuses an explicit --as for a desk, writing and minting nothing",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Command),
  ],
  ([hex, tail, slug, command]) =>
    Effect.gen(function* guard() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const thread = `mcp:${hex}${tail}`;
      const own = `${slug}/t3-${hex}`;
      const desk = `${slug}/desk`;
      const secrets = new Map<string, string>();
      const mailbox = fakeMailbox([]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secrets }
      );

      const out = yield* invoke(
        wiring,
        { HOME: home, RATKING_NAME: desk, T3CODE_THREAD_ID: thread },
        root,
        [...argsFor(command, "3n3k23fa"), "--json", "--as", desk]
      );

      const document = yield* Schema.decodeEffect(Document)(
        out.stdout.join("\n")
      );

      expect(yield* exitCode).toBe(2);
      expect(document.error?.why).toBe(signsAs(thread, own));
      expect(secrets.size).toBe(0);
      expect(yield* fs.exists(seats(home))).toBe(false);
      expect(mailbox.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);

const Allowed = Schema.Literals([
  "none",
  "as-own",
  "env-own",
  "env-off",
  "env-empty",
]);

it.effect.prop(
  "first use enrolls and mints the thread despite an empty or off RATKING_NAME",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Command),
    Arbitrary.schema(Allowed),
  ],
  ([hex, tail, slug, command, mode]) =>
    Effect.gen(function* allowed() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const thread = `mcp:${hex}${tail}`;
      const own = `${slug}/t3-${hex}`;
      const secrets = new Map<string, string>();

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        fakeMailbox([]).http,
        [],
        { secrets }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const base = { HOME: home, T3CODE_THREAD_ID: thread };

      const env = {
        "as-own": base,
        "env-empty": { ...base, RATKING_NAME: "" },
        "env-off": { ...base, RATKING_NAME: "off" },
        "env-own": { ...base, RATKING_NAME: own },
        none: base,
      }[mode];

      const flags = mode === "as-own" ? ["--as", own] : [];

      const out = yield* invoke(wiring, env, root, [
        ...argsFor(command, "3n3k23fa"),
        ...flags,
      ]);

      yield* exitCode;

      expect(out.stderr.join("\n")).not.toContain("signs as");
      expect([...secrets.keys()]).toEqual(
        command === "doctor" ? [] : [secretName(own)]
      );
      expect(yield* fs.exists(`${seats(home)}/${thread}.json`)).toBe(
        command !== "doctor"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 60_000 }
);

it.effect.prop(
  "malformed send, ask and reply do not enrol or mint a fresh T3 thread",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.gen(function* refusedSend() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const root = yield* checkout(slug);

      const thread = `mcp:${hex}${tail}`;

      const secrets = new Map<string, string>();

      const box = fakeMailbox([]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        box.http,
        [],
        { secrets }
      );

      for (const args of [
        ["send", "--to", "peer"],
        ["ask", "--to", "peer"],
        ["reply", "3mzkpkz7qbw2x"],
        [
          "send",
          "--to",
          "peer",
          "--type",
          "sh.mschf.agentgraph.turn",
          "--record",
          "missing.json",
        ],
      ]) {
        yield* invoke(wiring, { HOME: home, T3CODE_THREAD_ID: thread }, root, [
          ...args,
          "--json",
        ]);

        expect(yield* exitCode).toBe(2);
      }

      expect(secrets.size).toBe(0);
      expect(yield* fs.exists(seats(home))).toBe(false);
      expect(box.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);

const Operator = Schema.Literals([
  "retire-as-desk",
  "own-to-desk",
  "own-to-desk-equals",
  "own-to-other-project",
  "own-to-self",
  "own-to-sibling",
  "retire-name",
  "unretire",
  "retired",
  "global-provision",
  "global-snapshot",
  "seed-name-state",
  "retired-import",
  "resolve",
]);

const operatorArgs = (
  operator: typeof Operator.Type,
  own: string,
  desk: string,
  slug: string
) =>
  ({
    "global-provision": ["--log-level", "info", "provision", "--name", desk],
    "global-snapshot": ["--log-level=debug", "snapshot", "--out", "/x"],
    "own-to-desk": ["retire", "--as", own, "--successor", desk],
    "own-to-desk-equals": ["retire", `--as=${own}`, `--successor=${desk}`],
    "own-to-other-project": [
      "retire",
      "--as",
      own,
      "--successor",
      `other-${slug}/t3-00000000`,
    ],
    "own-to-self": ["retire", "--as", own, "--successor", own],
    "own-to-sibling": [
      "retire",
      "--as",
      own,
      "--successor",
      `${slug}/t3-ffffffff`,
    ],
    resolve: ["resolve", "--names", "/x", "--out", "/y"],
    "retire-as-desk": ["retire", "--as", desk],
    "retire-name": ["retire", "--name", desk],
    retired: ["retired"],
    "retired-import": ["retired-import", "--file", "/x"],
    "seed-name-state": ["seed-name-state", "--file", "/x", "--sha256", "0"],
    unretire: ["unretire", "--name", desk],
  })[operator];

const operatorExpectation = (
  operator: typeof Operator.Type,
  thread: string,
  own: string
) => {
  if (operator === "retire-as-desk") {
    return signsAs(thread, own);
  }

  return operator.startsWith("own-to")
    ? `T3 thread name ${own} cannot hand its mail to`
    : `T3 thread ${thread} cannot use operator authority`;
};

it.effect.prop(
  "in a T3 thread retire --as a desk is refused, retiring onto anything but a sibling thread in the same project is refused in both flag forms, and operator commands are refused even behind global flags",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.all(
      Operator.literals.map((operator) =>
        Effect.gen(function* operatorFence() {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped();
          const root = yield* checkout(slug);
          const thread = `mcp:${hex}${tail}`;
          const desk = `${slug}/desk`;
          const config = `${home}/pi.json`;

          yield* fs.writeFileString(
            config,
            JSON.stringify({
              didTemplate: "did:web:{agent}.agents.example.invalid",
              endpoint: "https://mailbox.example.invalid",
              serviceDid: "did:web:mailbox.example.invalid",
            })
          );

          const wiring = harness(
            yield* fs.makeTempDirectoryScoped(),
            fakeMailbox([]).http,
            []
          );

          const own = `${slug}/t3-${hex}`;

          const out = yield* invoke(
            wiring,
            { HOME: home, RATKING_CONFIG: config, T3CODE_THREAD_ID: thread },
            root,
            operatorArgs(operator, own, desk, slug)
          );

          const code = yield* exitCode;
          const stderr = out.stderr.join("\n");

          expect(yield* fs.exists(seats(home))).toBe(false);

          expect(code).toBe(2);
          expect(stderr).toContain(operatorExpectation(operator, thread, own));
        }).pipe(Effect.scoped)
      )
    ).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 120_000 }
);

const failingStore = SecretStore.of({
  add: () => Effect.fail(new SecretError({ reason: "store is read-only" })),
  exists: () => Effect.succeed(false),
  lease: () => Effect.succeed(Redacted.make("")),
});

it.effect.prop(
  "a mint failure names its cause and preserves a dead letter, excluding payloads flagged as deliberate credential handoffs",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([hex, tail, slug, sensitive]) =>
    Effect.gen(function* mintFailure() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const own = `${slug}/t3-${hex}`;
      const mailbox = fakeMailbox([]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secretStore: failingStore }
      );

      const env = { HOME: home, T3CODE_THREAD_ID: `${hex}${tail}` };

      const sent = yield* invoke(wiring, env, root, [
        "send",
        "--to",
        "peer",
        "--body",
        "keep me",
        "--json",
        ...(sensitive ? ["--allow-secret", "--encrypt"] : []),
      ]);

      expect(yield* exitCode).toBe(1);

      const document = yield* Schema.decodeEffect(Document)(
        sent.stdout.join("\n")
      );

      expect(document.error?.tag).toBe("NoIdentity");
      expect(document.error?.why).toContain(`Could not mint ${own}`);
      expect(document.error?.why).toContain("store is read-only");
      expect(document.error?.fix).toContain("Do not replay it");
      expect(mailbox.sends).toHaveLength(0);
      const letter = yield* readDeadLetter(home);

      expect(letter).toMatchObject({
        disposition: "review-only",
        failure: "NoIdentity",
      });

      if (sensitive) {
        expect(letter).toMatchObject({ redacted: true });

        expect(letter).not.toHaveProperty("send");
      } else {
        expect(letter).toMatchObject({
          send: { body: "keep me", thread: env.T3CODE_THREAD_ID, to: "peer" },
        });
      }

      const whoami = yield* invoke(wiring, env, root, ["whoami", "--json"]);

      expect(yield* exitCode).toBe(1);
      expect(
        yield* Schema.decodeEffect(Document)(whoami.stdout.join("\n"))
      ).toMatchObject({ error: { tag: "NoIdentity" }, ok: false });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);

it.live.prop(
  "an unconfirmed send keeps one review-only dead letter and every transport retry uses the original message ID",
  [Arbitrary.schema(Hex), Arbitrary.schema(Slug)],
  ([hex, slug]) =>
    Effect.gen(function* lostAdmissionReceipt() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const root = yield* checkout(slug);

      const thread = `mcp:launch:${hex.repeat(8)}`;

      const who = yield* people;

      const mailbox = fakeMailbox([]);

      const http = HttpClient.make((request) => {
        const response = mailbox.http.execute(request);

        return request.url.endsWith(".send")
          ? response.pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { error: "MailboxUnavailable" },
                    { status: 503 }
                  )
                )
              )
            )
          : response;
      });

      const wiring = harness(yield* fs.makeTempDirectoryScoped(), http, [], {
        secrets: new Map(),
      });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const out = yield* invoke(
        wiring,
        { HOME: home, T3CODE_THREAD_ID: thread },
        root,
        ["send", "--to", "peer", "--body", "keep me", "--json"]
      );

      expect(yield* exitCode).toBe(3);

      expect(
        new Set(mailbox.sends.map((envelope) => envelope.aad.messageId)).size
      ).toBe(1);

      expect(yield* readDeadLetter(home)).toMatchObject({
        disposition: "review-only",
        failure: "Uncertain",
        send: { body: "keep me", thread, to: "peer" },
      });

      const document = yield* Schema.decodeEffect(Document)(
        out.stdout.join("\n")
      );

      expect(document.error?.fix).toContain("Do not replay it");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

const State = Schema.Literals(["accepted", "delivered", "acked", "expired"]);

it.effect.prop(
  "plain inbox alongside a T3 relay lease prints exactly its unsettled count on stderr, or that the count timed out or failed and which command to run, acks nothing, including under --json",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Schema.Array(State).check(Schema.isMaxLength(5))),
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(Schema.Literals(["answers", "failed", "timed out"])),
  ],
  ([hex, tail, slug, states, json, count]) =>
    Effect.gen(function* pending() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const own = `${slug}/t3-${hex}`;
      const tester = seeded(who).values().next().value ?? "";
      const secrets = new Map([[secretName(own), tester]]);

      const mails = yield* Effect.all(
        states.map((state, index) =>
          mail(who, index + 1, state, { body: `held ${index}` })
        )
      );

      const now = yield* Clock.currentTimeMillis;

      const mailbox = fakeMailbox(mails, {
        did: who.tester.did,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
        generation: 1,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#other",
          kind: "ratking-t3-relay",
          sessionId: "t3-relay:thread",
        },
        leaseId: "3mzkpkz7qbw2x",
      });

      let walks = 0;

      const http = HttpClient.make((request) => {
        const url = new URL(request.url);

        if (
          !url.pathname.endsWith(".listWaiting") ||
          url.searchParams.has("beforeSeq")
        ) {
          return mailbox.http.execute(request);
        }

        walks += 1;

        if (count === "timed out" && walks === 2) {
          return Effect.forkDetach(TestClock.adjust("1 second")).pipe(
            Effect.andThen(Effect.never)
          );
        }

        return count === "failed" && walks === 2
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ error: "MailboxUnavailable" }, { status: 503 })
              )
            )
          : mailbox.http.execute(request);
      });

      const wiring = harness(yield* fs.makeTempDirectoryScoped(), http, [], {
        secrets,
      });

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const out = yield* invoke(
        wiring,
        { HOME: home, T3CODE_THREAD_ID: ` ${hex}${tail}\n` },
        root,
        json ? ["inbox", "--json"] : ["inbox"]
      );

      yield* exitCode;

      const unsettled = states.filter(
        (state) => state === "accepted" || state === "delivered"
      ).length;

      const line =
        count === "answers"
          ? pendingText(own, unsettled)
          : `🐀 T3 ${own} · unread count ${count} · to see your mail, run: ratking inbox`;

      expect(out.stderr).toEqual([line]);

      if (json) {
        expect(
          (yield* Schema.decodeEffect(Document)(out.stdout.join("\n"))).ok
        ).toBe(true);
      }

      expect(
        mailbox.calls.filter((call) =>
          WRITES.some((write) => call.nsid.endsWith(write))
        )
      ).toEqual([]);
      expect(mails.map((entry) => entry.state)).toEqual([...states]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

const Sending = Schema.Literals(["send", "reply", "ask"]);

it.effect.prop(
  "first send enrols an MCP launch thread; send, reply and ask ignore inherited names, sign as the thread and print the pending line",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Sending),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([hex, tail, slug, command, json]) =>
    Effect.gen(function* sendingLine() {
      const fs = yield* FileSystem.FileSystem;

      const home = yield* fs.makeTempDirectoryScoped();

      const root = yield* checkout(slug);

      const own = `${slug}/t3-${hex}`;

      const did = didFor("did:web:{agent}.agents.example.invalid", {}, own);

      const who = yield* peopleFor(did);

      const secrets = new Map([[secretName(own), JSON.stringify(who.tester)]]);

      const held = yield* mail(who, 1, "accepted", { body: "ask me" });
      const mailbox = fakeMailbox([held]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secrets }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const out = yield* invoke(
        wiring,
        {
          HOME: home,
          RATKING_NAME: `${slug}/desk`,
          T3CODE_THREAD_ID:
            command === "send"
              ? `mcp:launch:${hex.repeat(8)}`
              : `${hex}${tail}`,
        },
        root,
        [
          ...argsFor(command, held.event.receipt.message.messageId),
          ...(json ? ["--json"] : []),
        ]
      );

      expect(yield* exitCode).toBeUndefined();
      expect(mailbox.sends).toHaveLength(1);

      expect(mailbox.sends[0]?.aad.senderDid).toBe(did);

      expect(
        out.stderr.filter((line) => line.includes("RATKING_NAME"))
      ).toEqual([
        `Warning: ignoring inherited RATKING_NAME; this T3 thread signs as ${own}`,
      ]);

      expect(out.stderr.filter((line) => line.startsWith("🐀 T3"))).toEqual([
        pendingText(own, 1),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

const Standing = Schema.Literals([
  "gone",
  "gone-no-desk",
  "never",
  "unauthorized",
  "forbidden",
  "rate-limited",
  "unavailable",
  "active-unminted",
  "active-minting",
  "active-outage",
  "active-no-relay",
  "active-legacy",
  "malformed-document",
  "unreadable-retired",
  "active",
]);

const peerStatus = {
  active: [503, "MailboxUnavailable"],
  "active-legacy": [503, "MailboxUnavailable"],
  "active-minting": [404, "DocumentNotFound"],
  "active-no-relay": [404, "DocumentNotFound"],
  "active-outage": [503, "MailboxUnavailable"],
  "active-unminted": [404, "DocumentNotFound"],
  forbidden: [403, "Forbidden"],
  gone: [503, "MailboxUnavailable"],
  "gone-no-desk": [503, "MailboxUnavailable"],
  "malformed-document": [200, "NotADocument"],
  never: [404, "DocumentNotFound"],
  "rate-limited": [429, "RateLimitExceeded"],
  unauthorized: [401, "NotRegistered"],
  unavailable: [503, "MailboxUnavailable"],
  "unreadable-retired": [404, "DocumentNotFound"],
} as const;

type Expected = Option.Option<readonly [string, string, string]>;

const lookupFault = (seen: Refusal): Expected => {
  const http = `HTTP ${seen.status}`;
  const retry = "a retry is safe";
  const unavailable = "T3LookupUnavailable";
  const refused = "T3LookupRefused";

  const table: Record<typeof Standing.Type, Expected> = {
    active: Option.none(),
    "active-legacy": Option.none(),
    "active-minting": Option.some([unavailable, "still minting", retry]),
    "active-no-relay": Option.some([
      "T3Undeliverable",
      "has no live T3 relay",
      `--to ${seen.desk}`,
    ]),
    "active-outage": Option.some([unavailable, http, retry]),
    "active-unminted": Option.none(),
    forbidden: Option.some([refused, http, "ratking doctor"]),
    gone: Option.none(),
    "gone-no-desk": Option.none(),
    "malformed-document": Option.some([
      refused,
      "invalid document",
      "ratking doctor",
    ]),
    never: Option.none(),
    "rate-limited": Option.some([unavailable, http, retry]),
    unauthorized: Option.some([refused, http, "ratking doctor"]),
    unavailable: Option.some([unavailable, http, retry]),
    "unreadable-retired": Option.some([
      "T3SeatUnreadable",
      `${seen.file} is not a private regular file (mode 0644)`,
      `chmod 600 ${seen.file}`,
    ]),
  };

  return table[seen.standing];
};

const peerAnswers = (
  inner: HttpClient.HttpClient,
  status: number,
  error: string
) =>
  HttpClient.make((request) =>
    request.url.includes("getPeerDocument")
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error }, { status })
          )
        )
      : inner.execute(request)
  );

interface Refusal {
  readonly desk: string;
  readonly document: typeof Document.Type;
  readonly file: string;
  readonly sends: number;
  readonly standing: typeof Standing.Type;
  readonly status: number;
  readonly stderr: string;
  readonly target: string;
}

const expectUndeliverable = (seen: Refusal) => {
  const { error } = seen.document;

  expect(error?.tag).toBe("T3Undeliverable");
  expect(error?.why.startsWith(seen.target)).toBe(true);
  expect(seen.stderr).toContain(`T3Undeliverable: ${seen.target}`);

  if (seen.standing === "gone" || seen.standing === "active-unminted") {
    expect(error?.why).toContain(
      seen.standing === "gone" ? "which is gone" : "was never minted"
    );
    expect(error?.why).toContain(`its desk is ${seen.desk}`);
    expect(error?.fix).toContain(`--to ${seen.desk}`);
    expect(error?.desk).toBe(seen.desk);

    return;
  }

  expect(error?.why).toContain("no desk is on record");
  expect(error?.fix).not.toContain("--to");
  expect(error?.desk).toBeUndefined();
};

const expectRefusal = (seen: Refusal) => {
  if (seen.standing === "active" || seen.standing === "active-legacy") {
    expect(seen.document.ok).toBe(true);
    expect(seen.sends).toBe(1);

    return;
  }

  expect(seen.sends).toBe(0);

  const fault = lookupFault(seen);

  if (Option.isSome(fault)) {
    const [tag, why, fix] = fault.value;

    expect(seen.document.error?.tag).toBe(tag);
    expect(seen.document.error?.why).toContain(why);
    expect(`${seen.document.error?.why} ${seen.document.error?.fix}`).toContain(
      fix
    );
    expect(seen.document.error?.fix.includes("retry is safe")).toBe(
      tag === "T3LookupUnavailable"
    );

    return;
  }

  expectUndeliverable(seen);
};

const checkStanding = (
  hex: string,
  tail: string,
  slug: string,
  standing: typeof Standing.Type,
  notRegistered = false
) =>
  Effect.gen(function* refusal() {
    const fs = yield* FileSystem.FileSystem;
    const who = yield* people;
    const home = yield* fs.makeTempDirectoryScoped();
    const thread = `mcp:${hex}${tail}`;
    const target = `${slug}/t3-${hex}`;
    const desk = `${slug}/live-desk`;
    const mailbox = fakeMailbox([]);

    const now = yield* Clock.currentTimeMillis;

    const bare: EnrollmentValue = {
      enrolledAt: DateTime.formatIso(
        DateTime.makeUnsafe(
          standing === "active-minting" ? now - 30_000 : now - 600_000
        )
      ),
      lane: "t3",
      name: target,
      project: slug,
      row: `t3-${hex}`,
    };

    const record = standing === "gone-no-desk" ? bare : { ...bare, desk };

    if (
      standing === "gone" ||
      standing === "gone-no-desk" ||
      standing === "unreadable-retired"
    ) {
      yield* writeSeat(`${seats(home)}/retired`, thread, record);
    }

    if (standing === "unreadable-retired") {
      yield* fs.chmod(`${seats(home)}/retired/${thread}.json`, 0o644);
    }

    if (standing.startsWith("active")) {
      yield* writeSeat(seats(home), thread, record);
    }

    const [status, error] = peerStatus[standing];

    const lookup = peerAnswers(
      mailbox.http,
      status,
      notRegistered &&
        (standing === "active-minting" || standing === "active-no-relay")
        ? "NotRegistered"
        : error
    );

    const http = HttpClient.make((request) =>
      request.url.includes("getPresence")
        ? Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                did: who.peerDocument.id,
                held: standing !== "active-no-relay",
                renders: standing === "active" ? [T3_RELAY_RENDER] : undefined,
              })
            )
          )
        : lookup.execute(request)
    );

    const wiring = harness(yield* fs.makeTempDirectoryScoped(), http, [], {
      secrets: seeded(who),
    });

    if (
      standing === "active" ||
      standing === "active-legacy" ||
      (standing === "active-no-relay" && !notRegistered)
    ) {
      yield* Directory.use((directory) =>
        directory.record(target, who.peerDocument)
      ).pipe(Effect.provide(wiring));
    }

    const out = yield* invoke(wiring, { HOME: home }, home, [
      "send",
      "--as",
      "tester",
      "--to",
      target,
      "--body",
      "hello",
      "--json",
    ]);

    yield* exitCode;

    const document = yield* Schema.decodeEffect(Document)(
      out.stdout.join("\n")
    );

    expectRefusal({
      desk,
      document,
      file: `${seats(home)}/retired/${thread}.json`,
      sends: mailbox.sends.length,
      standing:
        standing === "active-no-relay" && notRegistered
          ? "active-unminted"
          : standing,
      status,
      stderr: out.stderr.join("\n"),
      target,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.prop(
  "a send to a gone or never-minted T3 thread is refused naming its desk, with --to advice only when a desk is on record; a failed lookup is a retryable unavailable error; a live one sends",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Standing),
  ],
  ([hex, tail, slug, standing]) => checkStanding(hex, tail, slug, standing),
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);

it.effect.prop(
  "404 NotRegistered preserves the T3 minting window and the desk advice once it has elapsed",
  [Arbitrary.schema(Hex), Arbitrary.schema(Tail), Arbitrary.schema(Slug)],
  ([hex, tail, slug]) =>
    Effect.forEach(
      ["active-minting", "active-no-relay"] as const,
      (standing) => checkStanding(hex, tail, slug, standing, true),
      { discard: true }
    ),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);

it.effect.prop(
  "a T3 copy without a relay does not stop the primary send",
  [Arbitrary.schema(Hex), Arbitrary.schema(Slug)],
  ([hex, slug]) =>
    Effect.gen(function* optionalCopy() {
      const fs = yield* FileSystem.FileSystem;

      const who = yield* people;

      const home = yield* fs.makeTempDirectoryScoped();

      const target = `${slug}/t3-${hex}`;

      const mailbox = fakeMailbox([]);

      const http = HttpClient.make((request) =>
        request.url.includes("getPresence")
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ did: who.otherDocument.id, held: false })
              )
            )
          : mailbox.http.execute(request)
      );

      const wiring = harness(yield* fs.makeTempDirectoryScoped(), http, [], {
        secrets: seeded(who),
      });

      yield* Directory.use((directory) =>
        directory
          .record("peer", who.peerDocument)
          .pipe(Effect.andThen(directory.record(target, who.otherDocument)))
      ).pipe(Effect.provide(wiring));

      const out = yield* invoke(wiring, { HOME: home }, home, [
        "send",
        "--as",
        "tester",
        "--to",
        "peer",
        "--cc",
        target,
        "--body",
        "hello",
        "--json",
      ]);

      expect(yield* exitCode).toBeUndefined();
      expect(
        (yield* Schema.decodeEffect(Document)(out.stdout.join("\n"))).ok
      ).toBe(true);
      expect(out.stderr.join("\n")).toContain("T3 copy skipped: no live relay");
      expect(mailbox.sends.map(({ aad }) => aad.recipientDid)).toEqual([
        who.peerDocument.id,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

const LookupStatus = Schema.Union([
  Schema.Undefined,
  Schema.Literals([400, 401, 403, 404, 429, 500, 503]),
]);

it.prop(
  "status-less failures and retryable HTTP statuses stay retryable",
  [Arbitrary.schema(LookupStatus)],
  ([status]) => {
    const fields =
      status === undefined
        ? { reason: "socket reset" }
        : { reason: "HTTP failure", status };

    expect(transient(new MailboxClientError(fields))).toBe(
      status === undefined || status === 429 || status >= 500
    );
  }
);
