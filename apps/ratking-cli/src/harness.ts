import { Settings } from "@rat-king/ratking-client/config";
import {
  AgentName,
  canonicalName,
  isReserved,
} from "@rat-king/ratking-client/name";
import { Config, Effect, FileSystem, Option, Schema, Stream } from "effect";

import { Usage } from "./faults.ts";

const envText = (key: string) =>
  Config.option(Config.String(key)).pipe(
    Effect.map(Option.map((value) => value.trim())),
    Effect.map(Option.filter((value) => value !== "")),
    Effect.orElseSucceed(Option.none<string>),
    Effect.map(Option.getOrUndefined)
  );

export const inheritedName = envText("RATKING_NAME");

const externalIds = [
  ["claude", "CLAUDE_CODE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["codex", "CODEX_SESSION_ID"],
  ["opencode", "OPENCODE_SESSION_ID"],
  ["grok", "GROK_SESSION_ID"],
] as const;

export interface Harness {
  readonly kind: (typeof externalIds)[number][0] | "pi";
  readonly session: string;
  readonly recorded?: string;
}

const PiHeader = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    parentSession: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1))
    ),
    type: Schema.Literal("session"),
  })
);

const readPiHeader = (file: string) =>
  Effect.gen(function* readHeader() {
    const fs = yield* FileSystem.FileSystem;

    const handle = yield* fs.open(file, { flag: "r" });

    const bytes = yield* handle.readAlloc(16_384);

    const text = Option.isSome(bytes)
      ? new TextDecoder().decode(bytes.value)
      : "";

    return yield* Schema.decodeUnknownEffect(PiHeader)(text.split("\n", 1)[0]);
  }).pipe(Effect.scoped, Effect.option);

const PiNameEntry = Schema.Struct({
  customType: Schema.Literal("ratking.name"),
  data: Schema.Struct({
    name: AgentName,
    session: Schema.String,
    source: Schema.String,
  }),
  type: Schema.Literal("custom"),
});

const decodeLine = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

const readPiName = (file: string, session: string) =>
  Effect.gen(function* readName() {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.stream(file).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.trim() !== ""),
      Stream.mapEffect((line) => decodeLine(line)),
      Stream.runFold(
        () => Option.none<string>(),
        (name, entry) =>
          Schema.is(PiNameEntry)(entry) &&
          entry.data.session === session &&
          entry.data.source !== "default"
            ? Option.some(entry.data.name)
            : name
      )
    );
  }).pipe(Effect.option);

export const detectHarness = Effect.fn("RatkingCli.detectHarness")(
  function* detectHarness(inherited: string) {
    for (const [kind, key] of externalIds) {
      const session = yield* envText(key);

      if (session !== undefined) {
        return { kind, session } satisfies Harness;
      }
    }

    const session = yield* envText("PI_SESSION_ID");

    if (session === undefined) {
      return null;
    }

    const launcherProject = yield* envText("MUSTER_PROJECT_SLUG");

    const launcherRow = yield* envText("MUSTER_AGENT");

    const launcher =
      launcherProject !== undefined && launcherRow !== undefined
        ? `${launcherProject}/${launcherRow}`
        : undefined;

    if (launcher !== undefined && inherited !== launcher) {
      return null;
    }

    const file = yield* envText("PI_SESSION_FILE");

    if (file === undefined) {
      return { kind: "pi", session } satisfies Harness;
    }

    const header = yield* readPiHeader(file);

    if (
      Option.isNone(header) ||
      header.value.id !== session ||
      header.value.parentSession === undefined
    ) {
      return null;
    }

    const succeeds = yield* envText("RATKING_SUCCEEDS");

    if (succeeds !== undefined) {
      const parent = yield* readPiHeader(header.value.parentSession);

      if (
        Option.exists(parent, ({ id }) => id === succeeds && id !== session)
      ) {
        return null;
      }
    }

    const recorded = yield* readPiName(file, session);

    if (Option.isNone(recorded)) {
      return null;
    }

    if (Option.isSome(recorded.value) && recorded.value.value !== inherited) {
      return {
        kind: "pi",
        recorded: recorded.value.value,
        session,
      } satisfies Harness;
    }

    return launcher === inherited
      ? ({ kind: "pi", session } satisfies Harness)
      : null;
  }
);

const isName = Schema.is(AgentName);

export const derivedHarnessName = (inherited: string, harness: Harness) =>
  Effect.gen(function* derive() {
    const slash = inherited.indexOf("/");

    if (slash === -1 || !isName(inherited)) {
      return null;
    }

    const digest = yield* Effect.promise(
      crypto.subtle.digest.bind(
        crypto.subtle,
        "SHA-256",
        new TextEncoder().encode(harness.session)
      )
    );

    const id = yield* Schema.encodeEffect(Schema.Uint8ArrayFromHex)(
      new Uint8Array(digest).subarray(0, 10)
    ).pipe(Effect.orDie);

    return `${inherited.slice(0, slash)}/${harness.kind}-${id}`;
  });

export const harnessSelection = Effect.fn("RatkingCli.harnessSelection")(
  function* harnessSelection(
    inherited: string | undefined,
    as: Option.Option<string>
  ) {
    if (inherited === undefined) {
      return null;
    }

    const harness = yield* detectHarness(inherited);

    if (harness === null) {
      return null;
    }

    const { reserved } = yield* Settings;

    const own =
      harness.recorded ?? (yield* derivedHarnessName(inherited, harness));

    const desk = canonicalName(reserved, inherited);

    const requested = Option.isSome(as)
      ? canonicalName(reserved, as.value)
      : undefined;

    if (requested === desk) {
      return yield* new Usage({
        accepted: own ?? "a distinct name whose key this machine holds",
        fix:
          own === null
            ? "set a project-scoped RATKING_NAME or use a distinct --as"
            : `drop --as; ratking signs as ${own} here`,
        reason: `${harness.kind} cannot use the inherited name ${desk}${own === null ? "" : `; this session signs as ${own}`}`,
      });
    }

    if (Option.isSome(as) && requested !== own) {
      return { derived: false, name: as.value };
    }

    if (
      own === null ||
      canonicalName(reserved, own) === desk ||
      (harness.recorded === undefined && isReserved(reserved, own))
    ) {
      return yield* new Usage({
        accepted:
          "a project-scoped RATKING_NAME with a free derived name, or a distinct --as",
        fix: "check RATKING_NAME or use --as with a distinct key held on this machine",
        reason: `${harness.kind} has no usable derived name for ${inherited}`,
      });
    }

    return { derived: harness.recorded === undefined, name: own };
  }
);

export const guardHarnessAs = (as: Option.Option<string>) =>
  Option.isSome(as)
    ? inheritedName.pipe(
        Effect.flatMap((inherited) => harnessSelection(inherited, as)),
        Effect.asVoid
      )
    : Effect.void;
