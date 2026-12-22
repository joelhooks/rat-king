// @effect-diagnostics nodeBuiltinImport:off -- A raw Node server can accept a request and never answer it.
import { createServer } from "node:http";
import type { RequestListener } from "node:http";

import { ConfigProvider, Effect, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";

import { settings } from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import type { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import type { StageConfig } from "../../../stacks/nest/stage-config.ts";

const Bound = Schema.Struct({ port: Schema.Int });

export const localServer = (onRequest: RequestListener) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer(onRequest);

      server.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      })
  ).pipe(
    Effect.flatMap((server) =>
      Schema.decodeUnknownEffect(Bound)(server.address())
    ),
    Effect.map(({ port }) => `http://127.0.0.1:${port}`)
  );

export const alarmStage = Effect.fn("Test.alarmStage")(function* alarmStage(
  base: typeof StageConfig.Type,
  ship: typeof ShipSettings.Type,
  origin: string,
  names: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const state = `${root}/state`;
  const credentials = `${root}/credentials`;

  yield* fs.makeDirectory(state, { mode: 0o700 });
  yield* fs.makeDirectory(credentials, { mode: 0o700 });

  const operator = yield* identity("did:web:operator.invalid");

  const entries = yield* Effect.forEach(["operator", ...names], (name) =>
    Effect.gen(function* entry() {
      const who =
        name === "operator"
          ? operator
          : yield* identity(`did:web:${name}.invalid`);

      return [name, { did: who.did, document: yield* document(who) }];
    })
  );

  const service = {
    didTemplate: "did:web:{agent}.invalid",
    endpoint: origin,
    serviceDid: "did:web:service.invalid",
    state,
  };

  yield* Effect.all([
    fs.writeFileString(
      `${root}/directory.json`,
      JSON.stringify(Object.fromEntries(entries))
    ),
    fs.writeFileString(`${root}/config.json`, JSON.stringify(service)),
    fs.writeFileString(`${credentials}/operator-key`, JSON.stringify(operator)),
  ]);

  return {
    config: {
      alarm: {
        broadcast: "desk-0",
        enabled: true,
        launchd: {
          errorLog: `${root}/error.log`,
          label: "alarm.invalid",
          node: "node",
          outputLog: `${root}/output.log`,
          path: "/fixture.invalid/bin",
          source: "/fixture.invalid",
        },
        musterDesk: "desk-0",
        notify: {
          config: `${root}/config.json`,
          directory: `${root}/directory.json`,
          secret: "operator-key",
        },
        owners: settings.owners,
        sources: { doctor: false, receipts: false },
      },
      runtime: {
        ...base.runtime,
        HOME: root,
        RAT_KING_ENDPOINT: origin,
        RAT_KING_SERVICE_DID: service.serviceDid,
        RAT_KING_STATE_DIR: state,
      },
      ship: { ...ship, checkpoint: `${root}/checkpoint` },
    },
    root,
    state,
    systemd: ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        CREDENTIALS_DIRECTORY: credentials,
        RAT_KING_SECRET_SOURCE: "systemd",
      })
    ),
  };
});

export const countedFiles = (fs: FileSystem.FileSystem) => {
  let busy = 0;

  const count = (change: number) =>
    Effect.sync(() => {
      busy += change;
    });

  const counted = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      count(1),
      () => operation,
      () => count(-1)
    );

  return {
    files: {
      ...fs,
      exists: (...args) => counted(fs.exists(...args)),
      makeDirectory: (...args) => counted(fs.makeDirectory(...args)),
      open: (...args) =>
        Effect.acquireRelease(count(1), () => count(-1)).pipe(
          Effect.andThen(fs.open(...args))
        ),
      readFileString: (...args) => counted(fs.readFileString(...args)),
      realPath: (...args) => counted(fs.realPath(...args)),
      remove: (...args) => counted(fs.remove(...args)),
      rename: (...args) => counted(fs.rename(...args)),
      stat: (...args) => counted(fs.stat(...args)),
      writeFileString: (...args) => counted(fs.writeFileString(...args)),
    } satisfies FileSystem.FileSystem,
    idle: TestClock.withLive(Effect.sleep("5 millis")).pipe(
      Effect.repeat({ until: () => busy === 0 })
    ),
  };
};
