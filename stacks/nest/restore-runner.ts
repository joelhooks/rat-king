import { NodeRuntime, NodeServices } from "@effect/platform-node";
import {
  digest,
  must,
  refuse,
  stopUnlessServing,
  listenerProbe,
} from "@rat-king/alchemy-nest/host-operations";
import type { Interface } from "@rat-king/alchemy-nest/host-operations";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { nodeService, storeService, startMailbox } from "./backup.ts";
import { restoreSnapshot } from "./restore.ts";

const Request = Schema.fromJsonString(
  Schema.Struct({
    archive: Schema.String,
    backupRoot: Schema.String,
    dataRoot: Schema.String,
    home: Schema.String,
    ipv4: Schema.String,
    reader: Schema.Struct({ path: Schema.String, sha256: Schema.String }),
    sidecar: Schema.Boolean,
  })
);

const program = Effect.gen(function* run() {
  const directory = process.argv.at(2);

  if (directory === undefined) {
    return yield* refuse("Missing restore directory");
  }

  const fs = yield* FileSystem.FileSystem;

  const input = yield* Schema.decodeUnknownEffect(Request)(
    yield* fs.readFileString(`${directory}/request.json`)
  );

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const record = (message: string) =>
    Effect.gen(function* append() {
      const file = yield* fs.open(`${directory}/events`, { flag: "a" });
      yield* file.writeAll(new TextEncoder().encode(`${message}\n`));
      yield* file.sync;
    }).pipe(
      Effect.scoped,
      Effect.catchCause(() =>
        Effect.logError("Could not persist restore progress", message)
      )
    );

  const shell: Pick<Interface, "exec"> = {
    exec: Effect.fn("Restore.exec")(
      function* execute(argv) {
        const [command, ...args] = argv;

        if (command === undefined) {
          return yield* refuse("Empty restore command");
        }

        if (command === "systemctl" && args[1] === "start") {
          yield* record(`starting ${args[2]}`);
        }

        const child = yield* spawner.spawn(
          ChildProcess.make(command, args, { stdin: "ignore" })
        );

        const result = yield* Effect.all(
          {
            code: child.exitCode,
            stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
            stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          },
          { concurrency: "unbounded" }
        );

        for (const diagnostic of result.stderr.split("\n")) {
          if (diagnostic.startsWith("failure: ")) {
            yield* Effect.logError(diagnostic);
          }
        }

        if (command === "python3") {
          const movement = (yield* fs
            .readFileString(`${directory}/events`)
            .pipe(Effect.orElseSucceed(() => "")))
            .split("\n")
            .findLast((event) => event.startsWith("dataMoved="));

          yield* Effect.log(movement ?? "dataMoved=unknown");
        }

        if (result.code !== 0 && command === "systemctl") {
          yield* record(
            `failure: systemctl ${args[1]} ${args[2]} exit=${result.code}`
          );
        }

        return {
          code: Number(result.code),
          stderr: result.stderr,
          stdout: result.stdout,
        };
      },
      Effect.scoped,
      Effect.mapError(() => refuse("Local restore command failed"))
    ),
  };

  const observe = (unit: string) =>
    shell
      .exec([
        "systemctl",
        "--user",
        "show",
        unit,
        "-p",
        "ActiveState",
        "--value",
      ])
      .pipe(
        Effect.map(({ code, stdout }) =>
          code === 0 ? stdout.trim() : "unknown"
        ),
        Effect.orElseSucceed(() => "unknown")
      );

  const checkpoint = (message: string) =>
    Effect.gen(function* observeWriters() {
      const marker = yield* fs.exists(`${directory}/../writer-lock`).pipe(
        Effect.map((present) => (present ? "set" : "clear")),
        Effect.orElseSucceed(() => "unknown")
      );

      const store = yield* observe(storeService);
      const node = yield* observe(nodeService);
      yield* Effect.log(
        message,
        `writerLock=${marker} seaweedfs=${store} celld=${node}`
      );
      yield* record(`writerLock=${marker}`);
      yield* record(`seaweedfs=${store}`);
      yield* record(`celld=${node}`);
      yield* record(message);
    });

  if (digest(yield* fs.readFile(input.reader.path)) !== input.reader.sha256) {
    yield* record("reader checksum mismatch");

    return yield* refuse("Restore reader checksum mismatch");
  }

  const verifyOriginals = record("checking original listeners").pipe(
    Effect.andThen(listenerProbe(shell, input.ipv4, true, input.sidecar)),
    Effect.onError(() =>
      checkpoint(
        "listener check failed on originals; inspect before restore-reconcile"
      )
    )
  );

  const recovery = process.argv.at(3);

  if (recovery === undefined) {
    if ((yield* fs.readFileString(`${directory}/events`)) !== "accepted\n") {
      return yield* refuse(
        "Request already claimed or reconciled; not running restore"
      );
    }

    yield* record("dataMoved=no");
    yield* record("acquiring backup lock");
    yield* restoreSnapshot(
      shell,
      input.dataRoot,
      input.backupRoot,
      input.home,
      input.archive,
      input.reader.path,
      checkpoint,
      verifyOriginals
    );
  } else {
    if (recovery !== "originals" && recovery !== "restored") {
      return yield* refuse("Expected a proven recovery pair");
    }

    yield* startMailbox(shell);

    if (input.sidecar) {
      const unit = "rat-king-claude-sidecar.service";

      yield* must(shell, ["systemctl", "--user", "start", unit]);
      yield* must(shell, ["systemctl", "--user", "is-active", unit]);
    }

    if (recovery === "originals") {
      yield* verifyOriginals;

      return yield* checkpoint("originals-restarted");
    }
  }

  yield* record("checking listeners");

  const serving = Effect.gen(function* serving() {
    const client = yield* HttpClient.HttpClient;

    const response = yield* client.get(
      `http://${input.ipv4}:18787/.well-known/rat-king/version`
    );

    return response.status === 200;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => false)
  );

  yield* listenerProbe(shell, input.ipv4, true, input.sidecar).pipe(
    Effect.onError(() =>
      stopUnlessServing(shell, serving, [
        nodeService,
        storeService,
        "rat-king-claude-sidecar.service",
      ]).pipe(
        Effect.ensuring(
          checkpoint(
            "listener check failed; inspect writer states before restore-reconcile"
          )
        )
      )
    )
  );

  return yield* checkpoint("restored");
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
