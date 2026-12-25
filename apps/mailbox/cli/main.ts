import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Defs from "@rat-king/lexicon/defs";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as Deliver from "@rat-king/lexicon/mailbox.deliver";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import {
  RatKingMailbox,
  layer,
  transportLayer,
  recordType,
} from "@rat-king/mailbox-client";
import type { OpenedMessage, SendOptions } from "@rat-king/mailbox-client";
import {
  Config,
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient } from "effect/http";

import { credentialProvider } from "../../../packages/ratking-client/src/systemd-credentials.ts";
import { enrollHost } from "./enroll-host.ts";
import { CliError, identitySource, readCliIdentity } from "./identity.ts";
import { markInboxRead } from "./mark-read.ts";
import { provision } from "./provision.ts";
import { recordRetired, recordRetiredFile } from "./record-retired.ts";
import { registerDocument } from "./register-document.ts";
import { provisionAgent } from "./register.ts";
import {
  deleteRole,
  listRetired,
  listRoles,
  retireName,
  setRole,
  setSuccessor,
  unretireName,
} from "./retire.ts";
import { secretStoreLayer } from "./secrets.ts";
import {
  documentBackfills,
  issuerBackfillPage,
  issuerDirectory,
  issuerSeedFromMailbox,
  seedDocuments,
  seedFromMailboxDids,
} from "./seed-documents.ts";
import { sendBody } from "./send-body.ts";
import { traffic } from "./traffic.ts";
import { isUsageError, refuseUsage } from "./usage.ts";

type MutableSendOptions = {
  -readonly [K in keyof SendOptions]: SendOptions[K];
};

interface ListParams {
  cursor?: string;
  afterSeq?: number;
  limit?: number;
}

interface MutableSecretOptions {
  config?: string;
  socket?: string;
}

const environment = Effect.gen(function* environment() {
  const fs = yield* FileSystem.FileSystem;

  const documents = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Array(Defs.DidDocument))
  )(yield* fs.readFileString(yield* Config.String("RAT_KING_DOCUMENTS"))).pipe(
    Effect.mapError(
      () => new CliError({ reason: "Invalid public DID documents" })
    )
  );

  return {
    documents,
    endpoint: yield* Config.String("RAT_KING_ENDPOINT"),
    serviceDid: yield* Config.String("RAT_KING_SERVICE_DID"),
  };
});

const withClient = <A, E, R>(
  agent: string,
  call: Effect.Effect<A, E, R | RatKingMailbox>
) =>
  Effect.gen(function* invokeClient() {
    const env = yield* environment;
    const identity = yield* readCliIdentity(agent);

    return yield* call.pipe(
      Effect.provide(
        layer({ ...env, identity }).pipe(Layer.provide(FetchHttpClient.layer))
      )
    );
  });

type CliOutput =
  | typeof Send.Output.Encoded
  | typeof List.Output.Encoded
  | typeof Ack.Output.Encoded
  | typeof Deliver.Output.Encoded
  | typeof Lease.Main.Encoded
  | Effect.Success<ReturnType<typeof provision>>
  | Effect.Success<ReturnType<typeof provisionAgent>>
  | Effect.Success<ReturnType<typeof registerDocument>>
  | Effect.Success<ReturnType<typeof enrollHost>>
  | Effect.Success<ReturnType<typeof retireName>>
  | Effect.Success<ReturnType<typeof unretireName>>
  | Effect.Success<ReturnType<typeof listRetired>>
  | Effect.Success<ReturnType<typeof setRole>>
  | Effect.Success<ReturnType<typeof deleteRole>>
  | Effect.Success<ReturnType<typeof listRoles>>
  | Effect.Success<ReturnType<typeof markInboxRead>>
  | Effect.Success<ReturnType<typeof seedDocuments>>
  | Effect.Success<ReturnType<typeof documentBackfills>>
  | Effect.Success<ReturnType<typeof seedFromMailboxDids>>
  | OpenedMessage
  | { released: true };

const print = (value: CliOutput) => Console.log(JSON.stringify(value));

const fenceFlags = {
  as: Flag.String("as"),
  generation: Flag.Int("generation"),
  leaseId: Flag.String("lease-id"),
};

const messageFlags = {
  ...fenceFlags,
  sender: Flag.String("sender"),
  tid: Flag.String("tid"),
};

const message = (args: { readonly sender: string; readonly tid: string }) =>
  Schema.decodeUnknownEffect(Schema.toType(Defs.MessageRef))({
    messageId: args.tid,
    senderDid: args.sender,
  });

const fence = (
  agent: string,
  args: { readonly leaseId: string; readonly generation: number }
) =>
  Effect.gen(function* loadFence() {
    const identity = yield* readCliIdentity(agent);

    return {
      did: identity.did,
      generation: args.generation,
      leaseId: args.leaseId,
    };
  });

const sendCommand = Command.make(
  "send",
  {
    body: Flag.String("body").pipe(Flag.optional),
    from: Flag.String("from"),
    generation: Flag.Int("generation").pipe(Flag.optional),
    leaseId: Flag.String("lease-id").pipe(Flag.optional),
    record: Flag.String("record").pipe(Flag.optional),
    to: Flag.String("to"),
    urgent: Flag.Boolean("urgent"),
  },
  Effect.fn("MailboxCli.send")(function* send(args) {
    const body = yield* sendBody({
      body: Option.getOrUndefined(args.body),
      record: Option.getOrUndefined(args.record),
    });

    const clientCall = Effect.gen(function* call() {
      const client = yield* RatKingMailbox;
      const leaseId = Option.getOrUndefined(args.leaseId);
      const generation = Option.getOrUndefined(args.generation);

      if ((leaseId === undefined) !== (generation === undefined)) {
        return yield* new CliError({
          reason: "Supply both --lease-id and --generation",
        });
      }

      const opts: MutableSendOptions = {};

      if (Option.isSome(args.record)) {
        opts.recordType = recordType(body);
      }

      if (args.urgent) {
        opts.urgent = true;
      }

      if (leaseId !== undefined && generation !== undefined) {
        opts.fence = yield* fence(args.from, { generation, leaseId });
      }

      return yield* Schema.encodeEffect(Send.Output)(
        yield* client.send(args.to, body, opts)
      );
    });

    yield* print(yield* withClient(args.from, clientCall));
  })
);

const listCommand = Command.make(
  "list",
  {
    afterSeq: Flag.Int("after-seq").pipe(Flag.optional),
    as: Flag.String("as"),
    cursor: Flag.String("cursor").pipe(Flag.optional),
    limit: Flag.Int("limit").pipe(Flag.optional),
  },
  Effect.fn("MailboxCli.list")(function* list(args) {
    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          const client = yield* RatKingMailbox;

          const params: ListParams = {};

          if (Option.isSome(args.cursor)) {
            params.cursor = args.cursor.value;
          }

          if (Option.isSome(args.afterSeq)) {
            params.afterSeq = args.afterSeq.value;
          }

          if (Option.isSome(args.limit)) {
            params.limit = args.limit.value;
          }

          return yield* Schema.encodeEffect(List.Output)(
            yield* client.list(params)
          );
        })
      )
    );
  })
);

const openCommand = Command.make(
  "open",
  { as: Flag.String("as"), file: Flag.String("file") },
  Effect.fn("MailboxCli.open")(function* open(args) {
    const fs = yield* FileSystem.FileSystem;

    const envelope = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Defs.EncryptedEnvelope)
    )(yield* fs.readFileString(args.file));

    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* (yield* RatKingMailbox).open(envelope);
        })
      )
    );
  })
);

export const identityCommand = Command.make(
  "identity",
  { as: Flag.String("as"), did: Flag.String("did") },
  Effect.fn("MailboxCli.identity")(function* identity(args) {
    if ((yield* identitySource) === "systemd") {
      return yield* new CliError({
        reason: "Local provisioning is disabled with systemd credentials",
      });
    }

    return yield* print(
      yield* provision(yield* Config.String("HOME"), args.as, args.did)
    );
  })
);

export const provisionFlags = {
  agent: Flag.String("agent"),
  did: Flag.String("did"),
  secret: Flag.String("secret").pipe(Flag.optional),
  secretsConfig: Flag.String("secrets-config").pipe(Flag.optional),
  secretsSocket: Flag.String("secrets-socket").pipe(Flag.optional),
};

export type ProvisionArgs = Command.Command.Config.Infer<typeof provisionFlags>;

export const provisionServices = (args: ProvisionArgs) => {
  const secretOptions: MutableSecretOptions = {};

  if (Option.isSome(args.secretsConfig)) {
    secretOptions.config = args.secretsConfig.value;
  }

  if (Option.isSome(args.secretsSocket)) {
    secretOptions.socket = args.secretsSocket.value;
  }

  return Layer.merge(FetchHttpClient.layer, secretStoreLayer(secretOptions));
};

export const provisionFromFlags = Effect.fn("MailboxCli.provision")(
  function* provisionFromFlags(args: ProvisionArgs) {
    const env = yield* environment;

    const input = {
      ...env,
      agent: args.agent,
      did: args.did,
      operatorSecret: yield* Config.String("RAT_KING_OPERATOR_IDENTITY"),
    };

    const template = yield* Config.option(
      Config.String("RAT_KING_AGENT_SECRET_TEMPLATE")
    );

    const secret = Option.orElse(args.secret, () =>
      template.pipe(
        Option.map((value) => value.replaceAll("{agent}", args.agent))
      )
    );

    const withSecret = Option.isSome(secret)
      ? { ...input, secret: secret.value }
      : input;

    return yield* provisionAgent(withSecret);
  }
);

export const provisionCommand = Command.make(
  "provision",
  provisionFlags,
  (args) =>
    provisionFromFlags(args).pipe(
      Effect.provide(provisionServices(args)),
      Effect.flatMap(print)
    )
);

const registerCommand = Command.make(
  "register",
  {
    did: Flag.String("did"),
    document: Flag.String("document"),
  },
  Effect.fn("MailboxCli.register")(function* register(args) {
    const env = yield* environment;
    const fs = yield* FileSystem.FileSystem;
    yield* print(
      yield* registerDocument({
        ...env,
        did: args.did,
        json: yield* fs.readFileString(args.document),
        operatorSecret: yield* Config.String("RAT_KING_OPERATOR_IDENTITY"),
      }).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
    );
  })
);

const enrollHostCommand = Command.make(
  "enroll-host",
  {
    did: Flag.String("did"),
    document: Flag.String("document"),
  },
  Effect.fn("MailboxCli.enrollHost")(function* enrollHostCommand(args) {
    const env = yield* environment;
    const fs = yield* FileSystem.FileSystem;
    yield* print(
      yield* enrollHost({
        did: args.did,
        endpoint: env.endpoint,
        json: yield* fs.readFileString(args.document),
        operatorSecret: yield* Config.String("RAT_KING_OPERATOR_IDENTITY"),
        serviceDid: env.serviceDid,
      }).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
    );
  })
);

const authority = Effect.gen(function* authority() {
  const env = yield* environment;

  return {
    endpoint: env.endpoint,
    operatorSecret: yield* Config.String("RAT_KING_OPERATOR_IDENTITY"),
    serviceDid: env.serviceDid,
  };
});

export const markReadCommand = Command.make(
  "mark-read",
  { did: Flag.String("did"), through: Flag.Int("through") },
  Effect.fn("MailboxCli.markRead")(function* markRead(args) {
    yield* print(
      yield* markInboxRead(yield* authority, args.did, args.through).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
      )
    );
  })
);

export const retireCommand = Command.make(
  "retire",
  {
    name: Flag.String("name"),
    successor: Flag.String("successor").pipe(Flag.optional),
  },
  Effect.fn("MailboxCli.retire")(function* retire(args) {
    yield* print(
      yield* retireName(yield* authority, args.name, args.successor).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
      )
    );
  })
);

export const recordRetiredCommand = Command.make(
  "record-retired",
  {
    batchSize: Flag.Int("batch-size").pipe(Flag.withDefault(100)),
    file: Flag.String("file"),
    pauseMs: Flag.Int("pause-ms").pipe(Flag.withDefault(1000)),
  },
  Effect.fn("MailboxCli.recordRetiredCommand")(
    function* recordRetiredCommand(args) {
      const fs = yield* FileSystem.FileSystem;
      const operator = yield* authority;
      yield* recordRetiredFile(
        yield* fs.readFileString(args.file),
        args.batchSize,
        args.pauseMs,
        (names) =>
          recordRetired(operator, names).pipe(
            Effect.flatMap((result) => Console.log(JSON.stringify(result)))
          )
      ).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]));
    }
  )
);

export const seedDocumentsCommand = Command.make(
  "seed-documents",
  { dryRun: Flag.Boolean("dry-run"), snapshot: Flag.String("snapshot") },
  Effect.fn("MailboxCli.seedDocuments")(function* seedDocumentsCommand(args) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = (file: string) =>
      fs
        .readFileString(path.join(args.snapshot, file))
        .pipe(
          Effect.mapError(
            () => new CliError({ reason: `Cannot read ${file} in --snapshot` })
          )
        );

    const runId = yield* SecureRandom.SecureRandom.use((random) =>
      random.uuidV4()
    ).pipe(Effect.provide(SecureRandom.layerWebCrypto));

    yield* print(
      yield* seedDocuments({
        directory: issuerDirectory(yield* authority),
        dryRun: args.dryRun,
        namesText: yield* read("names.json"),
        retiredText: yield* read("retired.json"),
        runId,
      }).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
    );
  })
).pipe(
  Command.withDescription(
    "Operator: seed the Issuer directory with live snapshot documents it lacks, asking only the Issuer. Prints one JSON receipt; conflicts are listed, never overwritten."
  )
);

export const documentBackfillsCommand = Command.make(
  "document-backfills",
  {},
  Effect.fn("MailboxCli.documentBackfills")(
    function* documentBackfillsCommand() {
      yield* print(
        yield* documentBackfills(issuerBackfillPage(yield* authority)).pipe(
          Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
        )
      );
    }
  )
).pipe(
  Command.withDescription(
    "Operator: print how many signer documents the Issuer learned by read-through backfill before cutover, and which."
  )
);

export const seedFromMailboxCommand = Command.make(
  "seed-from-mailbox",
  {
    did: Flag.String("did").pipe(Flag.atLeast(1)),
    dryRun: Flag.Boolean("dry-run"),
  },
  Effect.fn("MailboxCli.seedFromMailbox")(
    function* seedFromMailboxCommand(args) {
      const runId = yield* SecureRandom.SecureRandom.use((random) =>
        random.uuidV4()
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto));

      yield* print(
        yield* seedFromMailboxDids({
          call: issuerSeedFromMailbox(yield* authority),
          dids: args.did,
          dryRun: args.dryRun,
          runId,
        }).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
      );
    }
  )
).pipe(
  Command.withDescription(
    "Operator: recover signers the backfill missed. Choose --dry-run to preview without writing or --no-dry-run to cache missing documents in the Issuer. One of these flags is required. Both modes wake each Mailbox once per distinct DID, preserve conflicting documents and print one JSON receipt."
  )
);

export const unretireCommand = Command.make(
  "unretire",
  { name: Flag.String("name") },
  Effect.fn("MailboxCli.unretire")(function* unretire(args) {
    yield* print(
      yield* unretireName(yield* authority, args.name).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
      )
    );
  })
);

export const retiredCommand = Command.make(
  "retired",
  { cursor: Flag.String("cursor").pipe(Flag.optional) },
  Effect.fn("MailboxCli.retired")(function* retired(args) {
    yield* print(
      yield* listRetired(yield* authority, args.cursor).pipe(
        Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
      )
    );
  })
);

export const successorCommand = Command.make("successor").pipe(
  Command.withSubcommands([
    Command.make(
      "set",
      { name: Flag.String("name"), successor: Flag.String("successor") },
      Effect.fn("MailboxCli.successorSet")(function* successorSet(args) {
        yield* print(
          yield* setSuccessor(yield* authority, args.name, args.successor).pipe(
            Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
          )
        );
      })
    ).pipe(
      Command.withDescription(
        "Operator: re-point an already retired name to a row or role. Keeps retiredAt and by; takes no lease."
      )
    ),
  ])
);

export const roleCommand = Command.make("role").pipe(
  Command.withSubcommands([
    Command.make(
      "set",
      {
        name: Argument.String("name"),
        role: Flag.String("role"),
        target: Flag.String("target"),
      },
      Effect.fn("MailboxCli.roleSet")(function* roleSet(args) {
        yield* print(
          yield* setRole(yield* authority, {
            name: args.name,
            role: args.role,
            target: args.target,
          }).pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
        );
      })
    ).pipe(
      Command.withDescription(
        "Operator: create or replace a role that delivers to --target, with a one-line --role."
      )
    ),
    Command.make(
      "delete",
      { name: Argument.String("name") },
      Effect.fn("MailboxCli.roleDelete")(function* roleDelete(args) {
        yield* print(
          yield* deleteRole(yield* authority, args.name).pipe(
            Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
          )
        );
      })
    ).pipe(Command.withDescription("Operator: delete a role.")),
    Command.make(
      "list",
      { json: Flag.Boolean("json").pipe(Flag.withDefault(true)) },
      Effect.fn("MailboxCli.roleList")(function* roleList() {
        yield* print(
          yield* listRoles(yield* authority).pipe(
            Effect.provide([FetchHttpClient.layer, secretStoreLayer({})])
          )
        );
      })
    ).pipe(Command.withDescription("Operator: list every role as JSON.")),
  ])
);

const acquireCommand = Command.make(
  "acquire",
  {
    as: Flag.String("as"),
    expiresAt: Flag.String("expires-at"),
    sessionId: Flag.String("session-id"),
  },
  Effect.fn("MailboxCli.acquire")(function* acquire(args) {
    const identity = yield* readCliIdentity(args.as);
    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* Schema.encodeEffect(Lease.Main)(
            yield* (yield* RatKingMailbox).lease.acquire({
              did: identity.did,
              expiresAt: args.expiresAt,
              harness: {
                $type: "sh.mschf.ratking.runtime.lease#pi",
                sessionId: args.sessionId,
              },
            })
          );
        })
      )
    );
  })
);

const renewCommand = Command.make(
  "renew",
  { ...fenceFlags, expiresAt: Flag.String("expires-at") },
  Effect.fn("MailboxCli.renew")(function* renew(args) {
    const input = {
      ...(yield* fence(args.as, args)),
      expiresAt: args.expiresAt,
    };

    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* Schema.encodeEffect(Lease.Main)(
            yield* (yield* RatKingMailbox).lease.renew(input)
          );
        })
      )
    );
  })
);

const resolveCommand = Command.make(
  "resolve",
  { as: Flag.String("as"), did: Flag.String("did") },
  Effect.fn("MailboxCli.resolve")(function* resolve(args) {
    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* Schema.encodeEffect(Lease.Main)(
            yield* (yield* RatKingMailbox).lease.resolve(args.did)
          );
        })
      )
    );
  })
);

const releaseCommand = Command.make(
  "release",
  fenceFlags,
  Effect.fn("MailboxCli.release")(function* release(args) {
    const input = yield* fence(args.as, args);
    yield* withClient(
      args.as,
      Effect.gen(function* call() {
        yield* (yield* RatKingMailbox).lease.release(input);
      })
    );
    yield* print({ released: true });
  })
);

const leaseCommand = Command.make("lease").pipe(
  Command.withSubcommands([
    acquireCommand,
    renewCommand,
    resolveCommand,
    releaseCommand,
  ])
);

const deliverCommand = Command.make(
  "deliver",
  messageFlags,
  Effect.fn("MailboxCli.deliver")(function* deliver(args) {
    const input = {
      generation: args.generation,
      leaseId: args.leaseId,
      message: yield* message(args),
    };

    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* Schema.encodeEffect(Deliver.Output)(
            yield* (yield* RatKingMailbox).deliver(input)
          );
        })
      )
    );
  })
);

const ackCommand = Command.make(
  "ack",
  messageFlags,
  Effect.fn("MailboxCli.ack")(function* ack(args) {
    const input = {
      generation: args.generation,
      leaseId: args.leaseId,
      message: yield* message(args),
    };

    yield* print(
      yield* withClient(
        args.as,
        Effect.gen(function* call() {
          return yield* Schema.encodeEffect(Ack.Output)(
            yield* (yield* RatKingMailbox).ack(input)
          );
        })
      )
    );
  })
);

export const trafficCommand = Command.make(
  "traffic",
  {
    as: Flag.String("as"),
    cursor: Flag.String("cursor").pipe(Flag.withDefault("0")),
    follow: Flag.Boolean("follow"),
  },
  Effect.fn("MailboxCli.trafficCommand")(function* trafficCommand(args) {
    const env = yield* environment;
    const identity = yield* readCliIdentity(args.as);
    yield* traffic(args).pipe(
      Effect.provide(
        transportLayer(
          env.endpoint,
          `${env.serviceDid}#mailbox`,
          identity
        ).pipe(Layer.provide(FetchHttpClient.layer))
      )
    );
  })
);

export const command = Command.make("mailbox").pipe(
  Command.withSubcommands([
    sendCommand,
    listCommand,
    trafficCommand,
    openCommand,
    identityCommand,
    provisionCommand,
    registerCommand,
    enrollHostCommand,
    retireCommand,
    markReadCommand,
    unretireCommand,
    recordRetiredCommand,
    seedDocumentsCommand,
    documentBackfillsCommand,
    seedFromMailboxCommand,
    retiredCommand,
    successorCommand,
    roleCommand,
    leaseCommand,
    deliverCommand,
    ackCommand,
  ])
);

export const runMailbox = (args: readonly string[]) =>
  Command.runWith(command, { renderErrors: false, version: "0.1.0" })(
    args
  ).pipe(
    Effect.catchIf(isUsageError, refuseUsage(command, args)),
    Effect.provide(NodeServices.layer)
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    runMailbox(process.argv.slice(2)).pipe(
      Effect.provide(
        ConfigProvider.layer(
          credentialProvider({
            CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
            RAT_KING_SECRET_SOURCE: process.env.RAT_KING_SECRET_SOURCE,
          })
        )
      )
    )
  );
}
