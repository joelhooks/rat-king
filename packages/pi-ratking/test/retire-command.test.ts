// @effect-diagnostics asyncFunction:off -- Pi's extension API is the Promise boundary under test.
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { AgentName, secretName } from "@rat-king/ratking-client/name";
import type { ReservedValue } from "@rat-king/ratking-client/name";
import type { NotDelivered } from "@rat-king/ratking-client/ratking";
import { RatKing } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import {
  ratkingExtension,
  STATUS_EVENT,
  STATUS_RESULT_EVENT,
} from "../src/extension.ts";
import type { PiHost, SessionStart } from "../src/extension.ts";
import { RETIRE_COMMAND, retiredLine } from "../src/retire.ts";
import { runAction } from "../src/tool.ts";
import type { ToolText } from "../src/tool.ts";
import { harness } from "./harness.ts";
import { startSession } from "./start-session.ts";

const OWN = "rats-nest/nameless";

const OTHER = "rats-nest/other";

const REFUSED = /^ratking retire refused: .+ \| .+ \| .+$/u;

const RetireInput = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    successor: Schema.optionalKey(Schema.String),
  })
);

type Handler = (args: string, print: (line: string) => void) => Promise<void>;

const idle = async () => {};

interface Mailbox {
  readonly names: Set<string>;
  readonly retired: Set<string>;
  readonly roles: Map<string, string>;
  readonly successors: Map<string, string>;
  directoryAnswers: boolean;
  roleAnswers: boolean;
  readonly retires: (typeof RetireInput.Type)[];
  readonly http: HttpClient.HttpClient;
}

const UNCOUNTED = "Unread letters couldn't be counted.";

const WRITER = "did:web:rats-nest.writer.agents.example.invalid";

const mailbox = (reachable: boolean, unread?: number): Mailbox => {
  const retires: (typeof RetireInput.Type)[] = [];
  const names = new Set<string>();
  const retired = new Set<string>();
  const roles = new Map<string, string>();
  const successors = new Map<string, string>();
  const directoryState = { answers: true, roles: true };

  const retirementResponse = (input: typeof RetireInput.Type) =>
    reachable
      ? Response.json({
          ...input,
          by: "did:web:rats-nest.nameless.agents.example.invalid",
          did: "did:web:rats-nest.nameless.agents.example.invalid",
          retiredAt: "2026-10-19T00:00:00.000Z",
          ...(unread === undefined
            ? undefined
            : {
                unread: {
                  count: unread,
                  from: [{ count: unread, did: WRITER }],
                },
              }),
        })
      : Response.json({ error: "MailboxUnavailable" }, { status: 503 });

  const http = HttpClient.make((request) =>
    Effect.gen(function* fakeMailbox() {
      const url = new URL(request.url);

      if (url.pathname.endsWith(".resolveRecipient")) {
        if (!directoryState.roles) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        }

        let name = url.searchParams.get("name") ?? "";
        const chain = [name];

        for (;;) {
          const target = roles.get(name);
          const redirected = target === name ? undefined : target;

          const next =
            redirected ??
            (retired.has(name) ? successors.get(name) : undefined);

          if (next === undefined) {
            return HttpClientResponse.fromWeb(
              request,
              retired.has(name)
                ? Response.json(
                    { error: "Retired", message: `${name} is retired` },
                    { status: 410 }
                  )
                : Response.json({ chain, name })
            );
          }

          if (chain.includes(next) || chain.length > 3) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "RoleUnresolved" }, { status: 409 })
            );
          }

          chain.push(next);
          name = next;
        }
      }

      if (url.pathname.endsWith(".getPeerDocument")) {
        if (!directoryState.answers) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        }

        const did = url.searchParams.get("did") ?? "";

        const name = [...names].find(
          (candidate) =>
            did ===
            `did:web:${candidate.replace("/", ".")}.agents.example.invalid`
        );

        const peer = yield* document(
          yield* identity(did).pipe(Effect.orDie)
        ).pipe(Effect.orDie);

        if (name !== undefined && retired.has(name)) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "Retired" }, { status: 410 })
          );
        }

        return HttpClientResponse.fromWeb(
          request,
          name === undefined
            ? Response.json({ error: "NotRegistered" }, { status: 404 })
            : Response.json({ document: peer })
        );
      }

      const isRetire = request.url.endsWith(
        "sh.mschf.ratking.identity.retireName"
      );

      if (!(isRetire && Predicate.isTagged(request.body, "Uint8Array"))) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "MailboxUnavailable" }, { status: 503 })
        );
      }

      const input = yield* Schema.decodeUnknownEffect(RetireInput)(
        new TextDecoder().decode(request.body.body)
      ).pipe(Effect.orDie);

      retires.push(input);

      return HttpClientResponse.fromWeb(request, retirementResponse(input));
    })
  );

  const box = {
    get directoryAnswers() {
      return directoryState.answers;
    },
    set directoryAnswers(value: boolean) {
      directoryState.answers = value;
    },
    http,
    names,
    retired,
    retires,
    get roleAnswers() {
      return directoryState.roles;
    },
    set roleAnswers(value: boolean) {
      directoryState.roles = value;
    },
    roles,
    successors,
  };

  return box;
};

const boot = (
  state: string,
  box: Mailbox,
  known: readonly string[],
  started: boolean,
  nameless = false,
  reserved: ReservedValue = {}
) =>
  Effect.gen(function* bootExtension() {
    const commands = new Map<string, Handler>();

    let tool: (successor: string) => Effect.Effect<ToolText> = () =>
      Effect.die(`Tool not ready: ${commands.size}`);

    let lookup: (name: string) => Effect.Effect<void, NotDelivered> = () =>
      Effect.die(`Lookup not ready: ${commands.size}`);

    let recordRetired: (name: string) => Effect.Effect<void> = () =>
      Effect.die(`Directory not ready: ${commands.size}`);

    let start: (start: SessionStart) => Promise<void> = idle;
    let end: () => Promise<void> = idle;

    const pi: PiHost = {
      events: createEventBus(),
      onSessionEnd: (handler) => {
        end = handler;
      },
      onSessionStart: (handler) => {
        start = handler;
      },
      registerCommand: (name, command) => {
        commands.set(name, command.handler);
      },
      registerMessageRenderer: () => {},
      registerTool: () => {},
      sendMessage: () => {},
    };

    const peer = yield* document(
      yield* identity("did:web:successor.agents.example.invalid")
    );

    const secrets = new Map<string, string>();

    if (Object.hasOwn(reserved, OWN)) {
      const own = yield* identity(
        `did:web:${OWN.replace("/", ".")}.agents.example.invalid`
      );

      secrets.set(secretName(OWN), JSON.stringify(own));
    }

    const layer = Layer.effectDiscard(
      Directory.use((directory) =>
        Effect.gen(function* recordKnown() {
          const ratking = yield* RatKing;

          lookup = (name) => ratking.lookup(name).pipe(Effect.asVoid);
          recordRetired = (name) =>
            directory.recordRetired(name).pipe(Effect.orDie);
          tool = (successor) =>
            runAction("ratking", 1000, { action: "retire", successor }).pipe(
              Effect.provideService(RatKing, ratking)
            );
          box.names.add(OWN);

          for (const name of known) {
            box.names.add(name);
            yield* directory.record(name, peer).pipe(Effect.orDie);
          }
        })
      )
    ).pipe(
      Layer.provideMerge(harness(state, box.http, [], { reserved, secrets }))
    );

    yield* Effect.promise(async () => {
      await ratkingExtension({
        facts: (session) =>
          Effect.succeed({
            alive: () => false,
            env: nameless ? Option.none() : Option.some(OWN),
            nameless,
            pane: Option.none(),
            pid: 1,
            session,
          }),
        layer,
        tool: Effect.succeed("ratking"),
      })(pi);
    });

    if (started) {
      yield* Effect.promise(async () => {
        await startSession(start, { session: "test-session", warn: () => {} });
      });
    }

    const retire = (args: string) =>
      Effect.promise(async () => {
        const lines: string[] = [];

        await commands.get(RETIRE_COMMAND)?.(args, (line) => {
          lines.push(line);
        });

        return lines;
      });

    const reader = Effect.gen(function* readerStatus() {
      const answered = yield* Deferred.make<unknown>();

      pi.events.on(STATUS_RESULT_EVENT, (data) => {
        Deferred.doneUnsafe(answered, Effect.succeed(data));
      });
      pi.events.emit(STATUS_EVENT, { requestId: "status" });

      return yield* Deferred.await(answered).pipe(Effect.timeout("5 seconds"));
    });

    const stop = Effect.promise(async () => {
      await end();
    });

    return {
      commands,
      lookup: (name: string) => lookup(name),
      reader,
      recordRetired: (name: string) => recordRetired(name),
      retire,
      stop,
      tool: (successor: string) => tool(successor),
    };
  });

const Successor = AgentName.check(
  Schema.makeFilter((name: string) => name !== OWN && name !== OTHER)
);

it.live.prop(
  "/ratking-retire <successor> prints exactly the retired line, retires once, stops the reader, and repeats the line without a second mailbox call; a different successor is refused",
  [
    Arbitrary.schema(Successor),
    Schema.UndefinedOr(
      Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 2 }))
    ),
  ],
  ([successor, unread]) =>
    Effect.gen(function* retireOnce() {
      const left =
        unread === undefined
          ? UNCOUNTED
          : `${unread} letters left unread: ${unread} from rats-nest/writer.`;

      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const box = mailbox(true, unread);
      const pi = yield* boot(state, box, [successor, OTHER], true);

      expect([...pi.commands.keys()]).toContain(RETIRE_COMMAND);

      expect(yield* pi.retire(` ${successor} `)).toEqual([
        `ratking retired ${OWN} -> ${successor} | ${left}`,
      ]);
      expect(box.retires).toEqual([{ name: OWN, successor }]);
      expect(yield* pi.reader).toMatchObject({ reader: "retired" });

      expect(yield* pi.retire(successor)).toEqual([
        `ratking retired ${OWN} -> ${successor} | ${left}`,
      ]);

      const different = yield* pi.retire(OTHER);

      expect(different).toHaveLength(1);
      expect(different[0]).toMatch(REFUSED);
      expect(different[0]).toContain(`already retired to ${successor}`);
      expect(box.retires).toHaveLength(1);

      yield* pi.stop;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

const Refusal = Schema.Literals([
  "missing",
  "invalid",
  "unknown",
  "unreachable",
  "no-name",
]);

const refusalCase = {
  invalid: { args: "Not A Name!", what: "is not a Rat King name" },
  missing: { args: "   ", what: "successor missing" },
  "no-name": { args: OTHER, what: "this Pi has no Rat King name" },
  unknown: { args: "rats-nest/ghost", what: "is unknown" },
  unreachable: { args: OTHER, what: "mailbox unreachable" },
} as const;

it.live.prop(
  "every /ratking-retire refusal prints one what | why | next line naming its case, and the reader keeps its name",
  [Arbitrary.schema(Refusal)],
  ([refusal]) =>
    Effect.gen(function* refuse() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const box = mailbox(refusal !== "unreachable");
      const pi = yield* boot(state, box, [OTHER], refusal !== "no-name");
      const lines = yield* pi.retire(refusalCase[refusal].args);

      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(REFUSED);
      expect(lines[0]).toContain(refusalCase[refusal].what);
      expect(box.retires).toHaveLength(refusal === "unreachable" ? 1 : 0);
      expect(yield* pi.reader).not.toMatchObject({ reader: "retired" });

      yield* pi.stop;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 60_000 }
);

const acceptedCases = new Set([
  "behind-cut",
  "local-retired-live",
  "local-retired-role",
  "padded",
  "alias",
  "role",
  "self-role",
]);

const aliasCases = new Set(["alias", "self-alias"]);

const ownCases = new Set(["self", "self-alias"]);

const localRetiredCases = new Set(["local-retired-live", "local-retired-role"]);

const retiredCases = new Set(["retired", "retired-forwarded"]);

const roleCases = new Set([
  "role",
  "role-self",
  "local-retired-role",
  "role-outage",
]);

const refusalText = new Map([
  ["cached-retired", "retired"],
  ["no-name", "this pi has no rat king name"],
  ["outage", "check successor"],
  ["retired", "retired"],
  ["retired-forwarded", "retired"],
  ["role-outage", "check successor"],
  ["role-self", "own name"],
  ["self", "own name"],
  ["self-alias", "own name"],
  ["unknown", "unknown"],
]);

for (const surface of ["command", "tool"] as const) {
  for (const scenario of [
    "behind-cut",
    "local-retired-live",
    "local-retired-role",
    "padded",
    "alias",
    "self-alias",
    "cached-retired",
    "role-outage",
    "no-name",
    "unknown",
    "retired",
    "retired-forwarded",
    "role",
    "role-self",
    "self-role",
    "self",
    "outage",
  ] as const) {
    it.live.prop(
      `${surface} checks an exact successor: ${scenario}`,
      [Schema.Int.check(Schema.isBetween({ maximum: 103, minimum: 101 }))],
      ([size]) =>
        Effect.gen(function* exactSuccessor() {
          const fs = yield* FileSystem.FileSystem;
          const state = yield* fs.makeTempDirectoryScoped();
          const box = mailbox(true);

          const known = Array.from(
            { length: size },
            (_, index) => `fixture/row-${index}`
          );

          const successor = ownCases.has(scenario) ? OWN : "zzzz/last-row";
          const alias = "fixture-alias";

          const reserved = aliasCases.has(scenario)
            ? {
                [successor]: {
                  aliases: [alias],
                  did: `did:web:${successor.replace("/", ".")}.agents.example.invalid`,
                },
              }
            : {};

          const pi = yield* boot(
            state,
            box,
            known.slice(0, 100),
            true,
            scenario === "no-name",
            reserved
          );

          for (const name of [...known, "zzzz/last-row"]) {
            box.names.add(name);
          }

          if (scenario === "unknown") {
            box.names.delete(successor);
          }

          if (scenario === "cached-retired") {
            yield* pi.lookup(successor);
            box.retired.add(successor);
          }

          if (localRetiredCases.has(scenario)) {
            yield* pi.recordRetired(successor);
          }

          if (retiredCases.has(scenario)) {
            box.retired.add(successor);
          }

          if (scenario === "retired-forwarded") {
            box.names.add(OTHER);
            box.successors.set(successor, OTHER);
          }

          if (roleCases.has(scenario)) {
            box.names.delete(successor);
            box.names.add(OTHER);
            box.roles.set(successor, scenario === "role-self" ? OWN : OTHER);
          }

          if (scenario === "self-role") {
            box.roles.set(successor, successor);
          }

          box.directoryAnswers = scenario !== "outage";
          box.roleAnswers = scenario !== "role-outage";

          const argument = aliasCases.has(scenario) ? alias : successor;

          const wanted = scenario === "padded" ? `  ${argument}  ` : argument;

          const text =
            surface === "command"
              ? (yield* pi.retire(wanted)).join("\n")
              : (yield* pi.tool(wanted)).text;

          if (acceptedCases.has(scenario)) {
            expect(box.retires).toEqual([{ name: OWN, successor }]);
            expect(text).toContain(successor);
            expect(text).toContain(UNCOUNTED);

            if (`${surface}/${scenario}` === "command/alias") {
              expect(yield* pi.retire(alias)).toEqual([
                retiredLine(OWN, successor, UNCOUNTED),
              ]);
              expect(yield* pi.retire(successor)).toEqual([
                retiredLine(OWN, successor, UNCOUNTED),
              ]);
              expect(box.retires).toHaveLength(1);
            }
          } else {
            expect(box.retires).toHaveLength(0);
            expect(text.toLowerCase()).toContain(
              refusalText.get(scenario) ?? "refused"
            );

            if (scenario === "retired-forwarded") {
              expect(text).toContain(OTHER);
            }

            if (scenario === "no-name") {
              expect(text).toContain("retire from the Pi that holds the name");
              expect(text.toLowerCase()).not.toContain("retry");
            }
          }

          yield* pi.stop;
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      { arbitrary: { runs: 1 }, timeout: 60_000 }
    );
  }
}
