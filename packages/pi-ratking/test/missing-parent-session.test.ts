import {
  createAgentSession,
  createEventBus,
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { RatKing } from "@rat-king/ratking-client/ratking";
import {
  ConfigProvider,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vitest";

import {
  asPiExtension,
  collectFacts,
  ratkingExtension,
} from "../src/extension.ts";
import type { NamedFacts, NameEntryValue } from "../src/name.ts";
import { harness } from "./harness.ts";

const OWN = "own-session";

const PARENT = "parent-session";

const NAME = "project/desk";

const OLDER: NameEntryValue = {
  name: "project/desk-older",
  parent: { name: "project/elder", session: "elder-session" },
  session: "older-session",
  source: "forked",
};

const Restored = Schema.Struct({
  env: Schema.Literals([NAME, "project/other", ""]),
  inherited: Schema.Boolean,
  legacy: Schema.Boolean,
  notifier: Schema.Literals(["shows", "throws", "absent"]),
  older: Schema.Boolean,
  relation: Schema.Literals(["restart", "fork"]),
  resumed: Schema.Boolean,
  succeeds: Schema.Boolean,
});

const names = (input: typeof Restored.Type): readonly NameEntryValue[] => {
  const before: NameEntryValue =
    input.legacy && input.relation === "fork"
      ? { name: NAME, source: "env" }
      : { name: NAME, session: PARENT, source: "env" };

  const own: NameEntryValue =
    input.relation === "restart"
      ? { name: NAME, session: OWN, source: "env" }
      : {
          name: "project/desk-review",
          parent: { name: NAME, session: PARENT },
          session: OWN,
          source: "forked",
        };

  return [
    ...(input.older ? [OLDER] : []),
    ...(input.inherited || input.relation === "restart" ? [before] : []),
    ...(input.resumed ? [own] : []),
  ];
};

const environment = (input: typeof Restored.Type) => ({
  ...(input.env === "" ? undefined : { RATKING_NAME: input.env }),
  ...(input.relation === "restart" && input.succeeds
    ? { RATKING_SUCCEEDS: PARENT }
    : undefined),
  MUSTER_ROW: "desk",
});

type ParentFile = { readonly text: string } | "missing" | "directory";

const startRestoredPi = (input: typeof Restored.Type, parent: ParentFile) =>
  Effect.gen(function* restoredPi() {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const parentFile = `${cwd}/parent.jsonl`;
    const file = `${cwd}/own.jsonl`;
    const reader = yield* Deferred.make<NamedFacts>();
    const timestamp = "2026-01-01T00:00:00.000Z";

    const logged: string[] = [];

    if (parent === "directory") {
      yield* fs.makeDirectory(parentFile);
    } else if (parent !== "missing") {
      yield* fs.writeFileString(parentFile, parent.text);
    }

    const lines = [
      {
        cwd,
        id: OWN,
        parentSession: parentFile,
        timestamp,
        type: "session",
        version: CURRENT_SESSION_VERSION,
      },
      ...names(input).map((data, index) => ({
        customType: "ratking.name",
        data,
        id: `entry-${index}`,
        parentId: index === 0 ? null : `entry-${index - 1}`,
        timestamp,
        type: "custom",
      })),
    ];

    yield* fs.writeFileString(
      file,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`
    );

    const extension = ratkingExtension({
      facts: (session, label, _interactive, entries, parentSession) =>
        collectFacts(session, label, true, entries, parentSession).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: environment(input) })
            )
          )
        ),
      layer: Layer.mergeAll(
        harness(
          cwd,
          HttpClient.make(() => Effect.die("Unexpected request"))
        ),
        Layer.mock(RatKing, {
          run: (facts) => Deferred.succeed(reader, facts).pipe(Effect.asVoid),
        }),
        Logger.layer([
          Logger.make(({ message }) => {
            logged.push(String(message));
          }),
        ])
      ),
      tool: Effect.succeed("ratking"),
    });

    const settingsManager = SettingsManager.inMemory();

    const loader = new DefaultResourceLoader({
      agentDir: cwd,
      cwd,
      eventBus: createEventBus(),
      extensionFactories: [asPiExtension(extension)],
      noContextFiles: true,
      noPromptTemplates: true,
      noSkills: true,
      noThemes: true,
      settingsManager,
    });

    yield* Effect.promise(loader.reload.bind(loader, {}));

    const { session } = yield* Effect.promise(
      createAgentSession.bind(undefined, {
        agentDir: cwd,
        cwd,
        noTools: "builtin",
        resourceLoader: loader,
        sessionManager: SessionManager.open(file),
        settingsManager,
      })
    );

    yield* Effect.addFinalizer(() =>
      Effect.promise(
        session.extensionRunner.emit.bind(session.extensionRunner, {
          reason: "quit",
          type: "session_shutdown",
        })
      ).pipe(Effect.ensuring(Effect.sync(session.dispose.bind(session))))
    );

    const errors: string[] = [];
    const warnings: string[] = [];

    yield* Effect.promise(
      session.bindExtensions.bind(session, {
        mode: input.notifier === "absent" ? "print" : "tui",
        onError: ({ error }) => {
          errors.push(error);
        },
        ...(input.notifier === "absent"
          ? undefined
          : {
              uiContext: {
                ...session.extensionRunner.getUIContext(),
                notify: (message: string) => {
                  warnings.push(message);

                  if (input.notifier === "throws") {
                    throw new Error("Notifier failed");
                  }
                },
              },
            }),
      })
    );
    expect(errors).toEqual([]);

    const facts = yield* Deferred.await(reader).pipe(
      Effect.timeout("5 seconds")
    );

    return {
      facts: {
        name: Option.getOrUndefined(facts.env),
        reads: facts.reads,
        source: facts.source,
        successor: facts.successor,
      },
      logged: logged.filter((line) => line.includes("parent session file")),
      warnings,
    };
  }).pipe(Effect.scoped);

it.live.prop(
  "a Pi whose parent session file is missing, damaged or unreadable logs one plain warning in every mode, shows it where there is a screen, survives a notifier that throws, and starts its reader under the same name as with the file intact, or a derived name when that parent never recorded one",
  [Restored, Schema.Literals(["", "damaged", "{}"])],
  ([input, damage]) =>
    Effect.gen(function* proof() {
      const intact = yield* startRestoredPi(input, {
        text: `${JSON.stringify({ id: PARENT, type: "session" })}\n`,
      });

      expect(intact.facts.reads).toBe(true);
      expect([...intact.warnings, ...intact.logged]).toEqual([]);

      const restored = [
        { reason: "missing", start: yield* startRestoredPi(input, "missing") },
        {
          reason: "damaged",
          start: yield* startRestoredPi(input, { text: damage }),
        },
        {
          reason: "unreadable",
          start: yield* startRestoredPi(input, "directory"),
        },
      ];

      const earlier = names(input).findLast(({ session }) => session !== OWN);

      const unrecordedParent = names(input).every(
        ({ session }) => session === OLDER.session
      );

      for (const { reason, start } of restored) {
        const notice = `Rat King: the parent session file is ${reason}; ${
          earlier?.session === undefined
            ? "no earlier session is recorded here, so its parent is unknown"
            : `using parent ${earlier.session} from this session's name history`
        }.`;

        expect(start.logged).toEqual([notice]);
        expect(start.warnings).toEqual(
          input.notifier === "absent" ? [] : [notice]
        );

        if (input.older && unrecordedParent && input.env === "") {
          expect(start.facts).toMatchObject({ reads: true, source: "forked" });
          expect(start.facts.name).toMatch(/^project\/desk-older-/u);
        } else {
          expect(start.facts).toEqual(intact.facts);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 }, timeout: 60_000 }
);
