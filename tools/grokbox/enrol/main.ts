// @effect-diagnostics nodeBuiltinImport:off -- The enrol service binds one Node HTTP listener and hashes its pinned artifacts.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import {
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Semaphore,
} from "effect";
import { FetchHttpClient, HttpServer, HttpServerRequest } from "effect/http";
import type { PlatformError } from "effect/PlatformError";
import type { ChildProcessSpawner } from "effect/process";

import { settingsLayer } from "../../../packages/ratking-client/src/config.ts";
import { secretStoreLayer } from "../../../packages/ratking-client/src/secrets.ts";
import {
  fileLedger,
  fileWhois,
  issuerRegistrar,
  tailscaleWhois,
} from "./adapters.ts";
import { bootstrapScript } from "./bootstrap-script.ts";
import { KitManifest } from "./contract.ts";
import { limitLayer } from "./gate.ts";
import type { Whois } from "./gate.ts";
import { EnrolSettings, handle } from "./server.ts";

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const BoxConfig = Schema.StructWithRest(
  Schema.Struct({
    didTemplate: Schema.String,
    endpoint: Schema.String,
    serviceDid: Schema.String,
  }),
  [Schema.Record(Schema.String, Schema.Json)]
).check(
  Schema.makeFilter(
    (config) =>
      !Object.hasOwn(config, "secretsCommand") &&
      !Object.hasOwn(config, "issuer") &&
      !JSON.stringify(config).includes('"d":'),
    {
      expected: "a box pi.json with no issuer, secretsCommand or private key",
    }
  )
);

export const loadSettings = Effect.gen(function* loadSettings() {
  const fs = yield* FileSystem.FileSystem;

  const path = yield* Path.Path;

  const dir = yield* Config.String("GROKBOX_ENROL_KIT_DIR");

  const manifest = yield* fs
    .readFileString(path.join(dir, "manifest.json"))
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(KitManifest))
      )
    );

  const allowDirty = yield* Config.String("GROKBOX_ENROL_ALLOW_DIRTY").pipe(
    Config.withDefault("0")
  );

  if (manifest.dirty && allowDirty !== "1") {
    return yield* Effect.die(new Error("kit was built from a dirty tree"));
  }

  const kit = yield* fs.readFile(path.join(dir, "kit.tgz"));

  if (sha256(kit) !== manifest.kit) {
    return yield* Effect.die(new Error("kit.tgz does not match its manifest"));
  }

  const nodeFile = path.join(dir, manifest.node.tarball);

  const node = (yield* fs.exists(nodeFile))
    ? Option.some(yield* fs.readFile(nodeFile))
    : Option.none<Uint8Array>();

  if (Option.exists(node, (bytes) => sha256(bytes) !== manifest.node.sha256)) {
    return yield* Effect.die(
      new Error("node tarball does not match its manifest")
    );
  }

  const boxConfig = yield* fs
    .readFileString(yield* Config.String("GROKBOX_ENROL_BOX_CONFIG"))
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(BoxConfig))
      )
    );

  return EnrolSettings.of({
    bootstrap: bootstrapScript(
      yield* Config.String("GROKBOX_ENROL_URL"),
      manifest
    ),
    boxConfig,
    enrolLock: yield* Semaphore.make(1),
    gate: {
      node: yield* Config.String("GROKBOX_ENROL_NODE"),
      tag: yield* Config.String("GROKBOX_ENROL_TAG"),
    },
    kit,
    manifest,
    node,
    rotation: {
      alias: yield* Config.String("GROKBOX_ENROL_ALIAS"),
      didTemplate: boxConfig.didTemplate,
    },
  });
});

const limits = limitLayer({
  bootstrap: { limit: 60, periodMs: 3_600_000 },
  enrol: { limit: 12, periodMs: 3_600_000 },
  kit: { limit: 30, periodMs: 3_600_000 },
  node: { limit: 10, periodMs: 3_600_000 },
  probe: { limit: 240, periodMs: 3_600_000 },
});

export const whoisLayer = Layer.unwrap(
  Effect.gen(function* chooseWhois() {
    const file = yield* Config.option(
      Config.String("GROKBOX_ENROL_WHOIS_FILE")
    );

    const chosen: Layer.Layer<
      Whois,
      PlatformError | Schema.SchemaError,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
    > = Option.match(file, {
      onNone: () => tailscaleWhois,
      onSome: (path) => fileWhois(path),
    });

    return chosen.pipe(Layer.provide(NodeServices.layer));
  })
);

export const enrolServer = () =>
  Effect.gen(function* serve() {
    const host = yield* Config.String("GROKBOX_ENROL_HOST");

    const port = yield* Config.Port("GROKBOX_ENROL_PORT");

    const ledger = yield* Config.String("GROKBOX_ENROL_LEDGER");

    const services = Layer.mergeAll(
      Layer.effect(EnrolSettings, loadSettings),
      limits,
      whoisLayer,
      fileLedger(ledger),
      issuerRegistrar.pipe(
        Layer.provide(secretStoreLayer),
        Layer.provide(settingsLayer),
        Layer.provide(FetchHttpClient.layer)
      )
    ).pipe(Layer.provide(NodeServices.layer));

    const app = Effect.gen(function* app() {
      return yield* handle(yield* HttpServerRequest.HttpServerRequest);
    });

    return yield* Layer.launch(
      HttpServer.serve()(app).pipe(
        Layer.provide(services),
        Layer.provide(NodeHttpServer.layer(createServer, { host, port }))
      )
    );
  });
