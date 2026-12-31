import {
  reconcileBytes,
  refuse,
  textDigest,
  must,
} from "@rat-king/alchemy-nest/host-operations";
import type { Interface } from "@rat-king/alchemy-nest/host-operations";
import { Effect } from "effect";

import { fileRestoreReader } from "./restore-reader.ts";

export const installRestoreFile = Effect.fn("Restore.installFile")(
  function* install(
    shell: Interface,
    directory: string,
    name: string,
    source: string
  ) {
    const bytes = new TextEncoder().encode(source);
    const path = `${directory}/.restore-${textDigest(source)}-${name}`;

    const installed = yield* reconcileBytes(
      shell,
      { bytes, mode: 0o600, path },
      undefined,
      true
    );

    return { ...installed, bytes: bytes.byteLength };
  }
);

export const probeRestoreReader = Effect.fn("Restore.probeReader")(
  function* probe(shell: Interface, directory: string) {
    const reader = yield* installRestoreFile(
      shell,
      directory,
      "reader.py",
      yield* fileRestoreReader
    );

    const result = yield* must(shell, [
      "python3",
      "-I",
      reader.path,
      "snapshot-reader-probe",
      "/nonexistent",
      "/nonexistent",
    ]);

    if (result !== "SNAPSHOT_READER_TRANSPORT_OK\n") {
      return yield* refuse(
        "Restore reader probe failed; do not start a restore"
      );
    }

    yield* Effect.log(
      "SNAPSHOT_READER_TRANSPORT_OK",
      reader.bytes,
      reader.sha256
    );

    return reader;
  }
);
