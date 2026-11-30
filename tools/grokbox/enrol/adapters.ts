import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ListNames from "../../../packages/lexicon/src/identity.listNames.ts";
import * as Register from "../../../packages/lexicon/src/identity.register.ts";
import * as Retire from "../../../packages/lexicon/src/identity.retireName.ts";
import * as Runtime from "../../../packages/lexicon/src/runtime.ts";
import { Transport } from "../../../packages/lexicon/src/transport.ts";
import type { Request as XrpcRequest } from "../../../packages/lexicon/src/transport.ts";
import {
  Identity,
  transportLayer,
} from "../../../packages/mailbox-client/src/index.ts";
import { Settings } from "../../../packages/ratking-client/src/config.ts";
import { runCommand } from "../../../packages/ratking-client/src/process.ts";
import { SecretStore } from "../../../packages/ratking-client/src/secrets.ts";
import { Whois } from "./gate.ts";
import type { PeerValue } from "./gate.ts";
import type { PublicDocument, RowValue } from "./rotation.ts";
import {
  fingerprintOfDocument,
  generationOf,
  Generations,
  Ledger,
  LedgerError,
  NameTaken,
  Registrar,
  RegistrarError,
} from "./rotation.ts";

const WhoisOutput = Schema.Struct({
  Node: Schema.Struct({
    ComputedName: Schema.optionalKey(Schema.String),
    Name: Schema.optionalKey(Schema.String),
    StableID: Schema.optionalKey(Schema.String),
    Tags: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});

export const peerOfWhois = (json: string): Option.Option<PeerValue> =>
  Schema.decodeUnknownOption(Schema.fromJsonString(WhoisOutput))(json).pipe(
    Option.flatMap((output) => {
      const node =
        output.Node.ComputedName ?? output.Node.Name?.split(".")[0] ?? "";

      if (node.length === 0) {
        return Option.none();
      }

      const peer = { node, tags: output.Node.Tags ?? [] };

      return Option.some(
        output.Node.StableID === undefined
          ? peer
          : { ...peer, stableId: output.Node.StableID }
      );
    })
  );

export const tailscaleWhois = Layer.effect(
  Whois,
  Effect.gen(function* makeWhois() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const lookup = Effect.fn("Grokbox.whois")(function* lookup(
      address: string
    ) {
      const result = yield* runCommand([
        "tailscale",
        "whois",
        "--json",
        address,
      ]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.option
      );

      if (Option.isNone(result) || result.value.code !== 0) {
        return Option.none<PeerValue>();
      }

      return peerOfWhois(result.value.stdout);
    });

    return Whois.of({ lookup });
  })
);

export const fileWhois = (file: string) =>
  Layer.effect(
    Whois,
    Effect.gen(function* makeFileWhois() {
      const fs = yield* FileSystem.FileSystem;

      const table = yield* fs
        .readFileString(file)
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
            )
          )
        );

      return Whois.of({
        lookup: (address) =>
          Effect.succeed(
            Option.fromNullishOr(table[address.replace(/^::ffff:/u, "")]).pipe(
              Option.flatMap((entry) => peerOfWhois(JSON.stringify(entry)))
            )
          ),
      });
    })
  );

const ledgerFailed = (reason: string) => () => new LedgerError({ reason });

const registrarFailed = (reason: string) => () =>
  new RegistrarError({ reason });

interface RegistrarInput {
  readonly document?: PublicDocument;
  readonly name: string;
  readonly successor?: string;
}

const encode = (data: RegistrarInput) =>
  Schema.decodeUnknownEffect(Schema.toEncoded(Runtime.Data))(data).pipe(
    Effect.mapError(registrarFailed("request is not encodable"))
  );

export const fileLedger = (file: string) =>
  Layer.effect(
    Ledger,
    Effect.gen(function* makeLedger() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      return Ledger.of({
        read: fs.exists(file).pipe(
          Effect.flatMap((exists) =>
            exists
              ? fs
                  .readFileString(file)
                  .pipe(
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(
                        Schema.fromJsonString(Generations)
                      )
                    )
                  )
              : Effect.succeed([])
          ),
          Effect.mapError(ledgerFailed(`ledger ${file} is unreadable`))
        ),
        write: (generations) =>
          Effect.gen(function* write() {
            const temp = path.join(
              path.dirname(file),
              `.${path.basename(file)}.next`
            );

            yield* fs.writeFileString(
              temp,
              `${JSON.stringify(generations, null, 2)}\n`,
              { mode: 0o600 }
            );

            yield* fs.rename(temp, file);
          }).pipe(
            Effect.mapError(ledgerFailed(`ledger ${file} is unwritable`))
          ),
      });
    })
  );

const NamePage = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String),
  names: Schema.Array(
    Schema.Struct({
      document: Schema.Struct({
        verificationMethod: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            publicKeyJwk: Schema.optionalKey(
              Schema.Struct({
                x: Schema.optionalKey(Schema.String),
                y: Schema.optionalKey(Schema.String),
              })
            ),
          })
        ),
      }),
      name: Schema.String,
    })
  ),
});

const ErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.optionalKey(Schema.String),
});

export interface IssuerAnswer {
  readonly body: unknown;
  readonly status: number;
}

export type IssuerSend = (
  request: XrpcRequest
) => Effect.Effect<IssuerAnswer, RegistrarError>;

export const registrarOver = (send: IssuerSend) => {
  const call = Effect.fn("Grokbox.issuerCall")(function* call(
    nsid: string,
    input: XrpcRequest["input"],
    params?: XrpcRequest["params"]
  ) {
    const response = yield* send({
      input,
      method: params === undefined ? "POST" : "GET",
      nsid,
      params,
    });

    if (response.status !== 200) {
      const error = Schema.decodeUnknownOption(ErrorBody)(response.body);

      return yield* new RegistrarError({
        code: Option.match(error, {
          onNone: () => "",
          onSome: (answer) => answer.error,
        }),
        reason: `${nsid} HTTP ${response.status} ${Option.match(error, {
          onNone: () => "",
          onSome: (answer) => `${answer.error} ${answer.message ?? ""}`.trim(),
        })}`,
      });
    }

    return response.body;
  });

  const page = Effect.fn("Grokbox.namePage")(function* page(
    alias: string,
    cursor: Option.Option<string>
  ) {
    const params = yield* Schema.encodeEffect(ListNames.Params)({
      all: true,
      limit: 100,
      match: `${alias}-g`,
      ...Option.match(cursor, {
        onNone: () => ({}),
        onSome: (value) => ({ cursor: value }),
      }),
    }).pipe(Effect.mapError(registrarFailed("name filter is not encodable")));

    return yield* call(ListNames.Method.nsid, undefined, params).pipe(
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(NamePage)(body).pipe(
          Effect.mapError(registrarFailed("issuer answered an invalid list"))
        )
      )
    );
  });

  const rows = Effect.fn("Grokbox.rows")(function* rows(alias: string) {
    const found: RowValue[] = [];

    let cursor = Option.none<string>();

    for (let pages = 0; pages < 100; pages += 1) {
      const listed = yield* page(alias, cursor);

      for (const entry of listed.names) {
        if (generationOf(alias, entry.name) !== undefined) {
          found.push({
            fingerprint: fingerprintOfDocument(entry.document),
            name: entry.name,
          });
        }
      }

      if (listed.cursor === undefined) {
        return found;
      }

      cursor = Option.some(listed.cursor);
    }

    return yield* new RegistrarError({
      reason: `more than 100 pages of ${alias} rows`,
    });
  });

  return Registrar.of({
    register: (name, document) =>
      encode({ document, name }).pipe(
        Effect.flatMap((input) => call(Register.Method.nsid, input)),
        Effect.mapError((refusal): NameTaken | RegistrarError =>
          refusal.code === "NameTaken" ? new NameTaken({ row: name }) : refusal
        ),
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(Register.Output)(body).pipe(
            Effect.mapError(registrarFailed("issuer answered an invalid body"))
          )
        ),
        Effect.map((output) => output.did)
      ),
    retire: (name, successor) =>
      encode({ name, successor }).pipe(
        Effect.flatMap((input) => call(Retire.Method.nsid, input)),
        Effect.asVoid
      ),
    rows,
  });
};

export const issuerRegistrar = Layer.effect(
  Registrar,
  Effect.gen(function* makeRegistrar() {
    const settings = yield* Settings;

    const store = yield* SecretStore;

    const http = yield* HttpClient.HttpClient;

    const service = yield* Option.match(settings.issuer, {
      onNone: () => Effect.fail(new RegistrarError({ reason: "no issuer" })),
      onSome: (issuer) =>
        "endpoint" in issuer
          ? Effect.succeed(issuer)
          : Effect.fail(
              new RegistrarError({ reason: "issuer must be a service issuer" })
            ),
    });

    const send = Effect.fn("Grokbox.issuerSend")(function* send(
      request: XrpcRequest
    ) {
      const host = yield* store.lease(service.host).pipe(
        Effect.flatMap((secret) =>
          Schema.decodeEffect(Schema.fromJsonString(Identity))(
            Redacted.value(secret)
          )
        ),
        Effect.mapError(registrarFailed("host identity is not leasable"))
      );

      const response = yield* Transport.use((transport) =>
        transport.request(request)
      ).pipe(
        Effect.provide(
          transportLayer(
            service.endpoint,
            `${settings.serviceDid}#mailbox`,
            host
          )
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(registrarFailed("issuer is unreachable"))
      );

      return { body: response.body, status: response.status };
    });

    return registrarOver(send);
  })
);
