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
import type { PublicDocument } from "./rotation.ts";
import {
  Generations,
  Ledger,
  LedgerError,
  Registrar,
  RegistrarError,
} from "./rotation.ts";

const WhoisOutput = Schema.Struct({
  Node: Schema.Struct({
    ComputedName: Schema.String,
    MachineAuthorized: Schema.optionalKey(Schema.Boolean),
    Tags: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});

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

      const output = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(WhoisOutput)
      )(result.value.stdout).pipe(Effect.option);

      return output.pipe(
        Option.map((value) => ({
          authorized: value.Node.MachineAuthorized ?? false,
          node: value.Node.ComputedName,
          tags: value.Node.Tags ?? [],
        }))
      );
    });

    return Whois.of({ lookup });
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

const ErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.optionalKey(Schema.String),
});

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

    const call = Effect.fn("Grokbox.issuerCall")(function* call(
      nsid: string,
      input: XrpcRequest["input"]
    ) {
      const host = yield* store.lease(service.host).pipe(
        Effect.flatMap((secret) =>
          Schema.decodeEffect(Schema.fromJsonString(Identity))(
            Redacted.value(secret)
          )
        ),
        Effect.mapError(registrarFailed("host identity is not leasable"))
      );

      const request: XrpcRequest = {
        input,
        method: "POST",
        nsid,
        params: undefined,
      };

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

      if (response.status !== 200) {
        return yield* new RegistrarError({
          reason: `${nsid} HTTP ${response.status} ${Option.match(
            Schema.decodeUnknownOption(ErrorBody)(response.body),
            {
              onNone: () => "",
              onSome: (body) => `${body.error} ${body.message ?? ""}`.trim(),
            }
          )}`,
        });
      }

      return response.body;
    });

    return Registrar.of({
      register: (name, document) =>
        encode({ document, name }).pipe(
          Effect.flatMap((input) => call(Register.Method.nsid, input)),
          Effect.flatMap((body) =>
            Schema.decodeUnknownEffect(Register.Output)(body).pipe(
              Effect.mapError(
                registrarFailed("issuer answered an invalid body")
              )
            )
          ),
          Effect.map((output) => output.did)
        ),
      retire: (name, successor) =>
        encode({ name, successor }).pipe(
          Effect.flatMap((input) => call(Retire.Method.nsid, input)),
          Effect.asVoid
        ),
    });
  })
);
