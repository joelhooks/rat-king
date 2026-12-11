// @effect-diagnostics nodeBuiltinImport:off -- Pi dispatch identity and Unix descriptor operations need their native adapters.
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { hash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { DateTime, Effect } from "effect";

export const invocationScope = <A>() => new AsyncLocalStorage<A>();

export { randomUUID as dispatchTicket } from "node:crypto";

export const hashMessage = (text: string): string => hash("sha256", text);

export const matchesMessageHash = (text: string, sha256: string): boolean => {
  if (!/^[0-9a-f]{64}$/u.test(sha256)) {
    return false;
  }

  const actual = hash("sha256", text, "buffer");
  const expected = Buffer.from(sha256, "hex");

  return timingSafeEqual(actual, expected);
};

const privateFile = (filename: string, flags: number): number => {
  if (!path.isAbsolute(filename)) {
    throw new Error("T3 door file paths must be absolute");
  }

  const fd = openSync(
    filename,
    flags + constants.O_NOFOLLOW + constants.O_NONBLOCK,
    0o600
  );

  try {
    const info = fstatSync(fd);

    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.mode % 4096 !== 0o600
    ) {
      throw new Error(
        "T3 door files must be 0600 regular files owned by this user"
      );
    }

    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
};

export const readPrivate = (filename: string): string => {
  const fd = privateFile(filename, constants.O_RDONLY);

  try {
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
};

export const privateDirectory = (filename: string): void => {
  if (!path.isAbsolute(filename)) {
    throw new Error("T3 door stateDir must be absolute");
  }

  mkdirSync(filename, { mode: 0o700, recursive: true });

  const info = lstatSync(filename);

  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode % 4096 !== 0o700
  ) {
    throw new Error(
      "T3 door stateDir must be owned by this user and mode 0700"
    );
  }
};

export const ledgerPath = (
  dir: string,
  name: "ledger.sqlite" | "owner.sqlite"
): string => {
  privateDirectory(dir);

  const filename = path.join(dir, name);

  closeSync(privateFile(filename, constants.O_CREAT + constants.O_RDWR));

  return filename;
};

export const flushTranscript = (file: string): void => {
  const fd = openSync(
    file,
    constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
  );

  try {
    const info = fstatSync(fd);

    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw new Error(
        "T3 door transcript must be a regular file owned by this user"
      );
    }

    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const isErrno = (error: Error, code: string): boolean =>
  "code" in error && error.code === code;

export const nativeSessionFile = (dir: string): string => {
  privateDirectory(dir);

  const filename = path.join(dir, "rpc-native.jsonl");
  const timestamp = Effect.runSync(DateTime.nowAsDate).toISOString();

  const header = JSON.stringify({
    cwd: process.cwd(),
    id: randomUUID(),
    timestamp,
    type: "session",
    version: 3,
  });

  try {
    writeFileSync(filename, `${header}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error) || !isErrno(error, "EEXIST")) {
      throw error;
    }
  }

  closeSync(privateFile(filename, constants.O_RDONLY));

  return filename;
};

const socketName = /^door-[a-f0-9]{8}\.sock$/u;

const checkSocketPath = (filename: string): void => {
  if (Buffer.byteLength(filename) >= 104) {
    throw new Error(
      "T3 door socket path is too long; choose a shorter stateDir"
    );
  }
};

const removeIfPresent = (filename: string): void => {
  try {
    unlinkSync(filename);
  } catch (error) {
    if (!(error instanceof Error) || !isErrno(error, "ENOENT")) {
      throw error;
    }
  }
};

export const cleanOrphanedSockets = (dir: string): void => {
  privateDirectory(dir);

  for (const name of readdirSync(dir)) {
    if (socketName.test(name)) {
      const filename = path.join(dir, name);
      const info = lstatSync(filename, { throwIfNoEntry: false });

      if (
        info !== undefined &&
        info.isSocket() &&
        info.uid === process.getuid?.()
      ) {
        removeIfPresent(filename);
      }
    }
  }
};

export const allocateEndpoint = (dir: string) => {
  privateDirectory(dir);

  const name = `door-${randomUUID().slice(0, 8)}.sock`;
  const pointer = path.join(dir, "endpoint");
  const temporary = path.join(dir, `${name}.endpoint`);
  const filename = path.join(dir, name);

  checkSocketPath(filename);

  return {
    cleanup: () => {
      removeIfPresent(filename);
      removeIfPresent(temporary);

      try {
        if (readPrivate(pointer) === name) {
          removeIfPresent(pointer);
        }
      } catch (error) {
        if (!(error instanceof Error) || !isErrno(error, "ENOENT")) {
          throw error;
        }
      }
    },
    path: filename,
    publish: () => {
      chmodSync(filename, 0o600);
      writeFileSync(temporary, name, { flag: "wx", mode: 0o600 });
      renameSync(temporary, pointer);
    },
  };
};

export const readEndpoint = (dir: string): string => {
  privateDirectory(dir);

  const name = readPrivate(path.join(dir, "endpoint"));

  if (!socketName.test(name)) {
    throw new Error("Invalid T3 door endpoint");
  }

  const filename = path.join(dir, name);

  checkSocketPath(filename);

  const info = lstatSync(filename);

  if (
    !info.isSocket() ||
    info.uid !== process.getuid?.() ||
    info.mode % 4096 !== 0o600
  ) {
    throw new Error(
      "T3 door endpoint must be a 0600 socket owned by this user"
    );
  }

  return filename;
};
