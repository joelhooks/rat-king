import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { sendingOptions } from "@rat-king/ratking-client/compose";
import { settingsLayer } from "@rat-king/ratking-client/config";
import type { NotConfigured, Settings } from "@rat-king/ratking-client/config";
import { directoryLayer } from "@rat-king/ratking-client/directory";
import { ensureIdentity } from "@rat-king/ratking-client/identity";
import { issuerLayer } from "@rat-king/ratking-client/issuer";
import {
  secretStoreLayer,
  systemdSecretStoreLayer,
} from "@rat-king/ratking-client/secrets";
import type { SecretStore } from "@rat-king/ratking-client/secrets";
import { attachSender, sendTextFast } from "@rat-king/ratking-client/send-fast";
import type { FastSendOptions } from "@rat-king/ratking-client/send-fast";
import {
  NotDelivered,
  recipientWarningLines,
} from "@rat-king/ratking-client/send-types";
import type { Delivered } from "@rat-king/ratking-client/send-types";
import { withSummaryLead } from "@rat-king/ratking-client/summary";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { ChildProcessSpawner } from "effect/process";
import * as References from "effect/References";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { Usage } from "./faults.ts";
import { harnessSelection, inheritedName } from "./harness.ts";
import { emit, refuse, withField } from "./output.ts";
import type { Report } from "./output.ts";
import { recipientsOf, sentLine } from "./render.ts";
import { recordSent } from "./sent.ts";

export interface FastSendArgs {
  readonly allowSecret: boolean;
  readonly as: Option.Option<string>;
  readonly body: string;
  readonly cc: readonly string[];
  readonly ccOnPurpose: boolean;
  readonly encrypt: boolean;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly summary: Option.Option<string>;
  readonly to: string;
}

const cliLogger = Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)]);

const fastCoreLayer = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  FetchHttpClient.layer
);

const usage = (reason: string, fix: string) =>
  new Usage({
    accepted: "exactly one of --body or --record with --type",
    fix,
    reason,
  });

const readBody = Effect.fn("RatkingCli.fastReadBody")(function* readBody(
  body: string,
  stdioLayer?: Layer.Layer<Stdio.Stdio>
) {
  if (body !== "-") {
    return body;
  }

  const read = Stdio.Stdio.use((stdio) =>
    stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)
  ).pipe(
    Effect.mapError(() =>
      usage(
        "Could not read the body from stdin",
        'echo "text" | ratking send --to <name> --body -'
      )
    )
  );

  return stdioLayer === undefined
    ? yield* usage(
        "Could not read the body from stdin",
        'echo "text" | ratking send --to <name> --body -'
      )
    : yield* read.pipe(Effect.provide(stdioLayer));
});

const deliveredDocument = (delivered: Delivered) => {
  const receipt = withField(
    withField(
      {
        id: delivered.id,
        recipients: recipientsOf(delivered),
        seq: delivered.seq,
        to: delivered.to,
      },
      "presence",
      delivered.presence
    ),
    "resolvedTo",
    delivered.resolvedTo
  );

  return withField(
    withField(receipt, "directoryUnchecked", delivered.directoryUnchecked),
    "droppedCc",
    delivered.droppedCc
  );
};

const deliveryNotes = (delivered: Delivered) => [
  ...recipientWarningLines(delivered),
  ...(delivered.presence === undefined ? [] : [delivered.presence]),
];

const resolveFastSigner = Effect.fn("RatkingCli.resolveFastSigner")(
  function* resolveFastSigner(as: Option.Option<string>) {
    const env = yield* inheritedName;

    const selected = yield* harnessSelection(env, as);

    if (selected !== null) {
      if (selected.derived) {
        yield* ensureIdentity(selected.name).pipe(
          Effect.mapError(
            (failure) =>
              new NotDelivered({
                code: "NoIdentity",
                reason: `Could not mint ${selected.name}: ${failure.reason}`,
              })
          )
        );
      }

      return selected.name;
    }

    if (Option.isSome(as)) {
      return as.value;
    }

    if (env !== undefined) {
      return env;
    }

    return yield* new Usage({
      accepted:
        "--as <name> for a name whose key this machine holds, or RATKING_NAME",
      fix: "ratking whoami --as <name>",
      reason: "No Rat King name: neither --as nor RATKING_NAME is set",
    });
  }
);

export interface RawFastSendArgs {
  readonly allowSecret: boolean;
  readonly as: string | undefined;
  readonly body: string;
  readonly cc: readonly string[];
  readonly ccOnPurpose: boolean;
  readonly encrypt: boolean;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly summary: string | undefined;
  readonly to: string;
}

export interface FastSendRuntime {
  readonly spawnerLayer?: Layer.Layer<
    ChildProcessSpawner.ChildProcessSpawner,
    never,
    FileSystem.FileSystem | Path.Path
  >;
  readonly stdioLayer?: Layer.Layer<Stdio.Stdio>;
}

const makeSenderLayer = (
  spawnerLayer?: FastSendRuntime["spawnerLayer"]
): Layer.Layer<
  | SecretStore
  | Settings
  | Layer.Success<typeof issuerLayer>
  | Layer.Success<typeof directoryLayer>
  | Layer.Success<typeof fastCoreLayer>,
  NotConfigured
> => {
  const secrets: Layer.Layer<
    SecretStore,
    never,
    Settings | FileSystem.FileSystem | Path.Path
  > =
    spawnerLayer === undefined
      ? systemdSecretStoreLayer
      : secretStoreLayer.pipe(Layer.provide(spawnerLayer));

  return issuerLayer.pipe(
    Layer.provideMerge(secrets),
    Layer.provideMerge(directoryLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(fastCoreLayer)
  );
};

export const runFastSend = (
  raw: RawFastSendArgs,
  runtime: FastSendRuntime = {}
) => {
  const args: FastSendArgs = {
    allowSecret: raw.allowSecret,
    as: Option.fromNullishOr(raw.as),
    body: raw.body,
    cc: raw.cc,
    ccOnPurpose: raw.ccOnPurpose,
    encrypt: raw.encrypt,
    json: raw.json,
    quiet: raw.quiet,
    summary: Option.fromNullishOr(raw.summary),
    to: raw.to,
  };

  return Effect.gen(function* runFastSendProgram() {
    if (args.to.trim() === "") {
      return yield* usage(
        "Invalid destination or body/record flags",
        'ratking send --to <name> --body "..."'
      );
    }

    const rawBody = yield* readBody(args.body, runtime.stdioLayer);

    const signer = yield* resolveFastSigner(args.as);

    const { attached, own } = yield* attachSender(signer);

    const { clamp, options } = sendingOptions({
      allowSecret: args.allowSecret ? true : undefined,
      ccOnPurpose: args.ccOnPurpose ? true : undefined,
      encrypt: args.encrypt ? true : undefined,
      quiet: args.quiet ? true : undefined,
      summary: Option.getOrUndefined(args.summary),
    });

    const withCc: FastSendOptions = { ...options, cc: args.cc };

    const text = withSummaryLead(clamp?.full, rawBody) ?? "";

    const delivered = yield* sendTextFast(own, args.to.trim(), text, withCc);

    yield* recordSent({
      body: text,
      from: attached.name,
      id: delivered.id,
      seq: delivered.seq,
      summary: Option.getOrElse(args.summary, () => text),
      thread: delivered.id,
      to: delivered.to,
    });

    return {
      document: withField(
        withField(
          { delivered: deliveredDocument(delivered) },
          "hint",
          delivered.hint
        ),
        "note",
        clamp?.note
      ),
      lines: [
        sentLine("sent", delivered),
        ...deliveryNotes(delivered),
        ...(delivered.hint === undefined ? [] : [delivered.hint]),
        ...(clamp === undefined ? [] : [clamp.note]),
      ],
    } satisfies Report;
  }).pipe(
    Effect.provide(makeSenderLayer(runtime.spawnerLayer)),
    Deadline.timeoutOrElse({
      duration: Deadline.OPERATION_MS,
      orElse: () =>
        Effect.fail(
          new NotDelivered({
            code: "Uncertain",
            reason:
              "Caller deadline exceeded; check pending/inbox before resending a dispatched message.",
          })
        ),
    }),
    Effect.matchEffect({
      onFailure: (fault) =>
        refuse(
          args.json,
          "send",
          {
            as: Option.getOrElse(args.as, () => "<name>"),
            thread: false,
          },
          fault
        ),
      onSuccess: (report) => emit(args.json, "send", report),
    }),
    Effect.provideService(References.MinimumLogLevel, "Warn"),
    Effect.provide(cliLogger)
  );
};
