// @effect-diagnostics nodeBuiltinImport:off -- Unix files require descriptor ownership, O_NOFOLLOW, fsync and atomic endpoint publication.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { DateTime, Effect } from "effect";

const privateFile = (filename: string, flags: number): number => {
  if (!path.isAbsolute(filename)) {
    throw new Error("T3 door file paths must be absolute");
  }

  const fd = openSync(filename, flags + constants.O_NOFOLLOW, 0o600);
  const info = fstatSync(fd);

  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    info.mode % 0o100 !== 0
  ) {
    closeSync(fd);
    throw new Error(
      "T3 door files must be private, regular files owned by this user"
    );
  }

  return fd;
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
  const info = statSync(filename, { throwIfNoEntry: false });

  if (
    info === undefined ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode % 0o100 !== 0
  ) {
    throw new Error("T3 door stateDir must be owned by this user and private");
  }
};

export const ledgerPath = (dir: string): string => {
  const filename = path.join(dir, "ledger.sqlite");
  closeSync(privateFile(filename, constants.O_CREAT + constants.O_RDWR));

  return filename;
};

export const flushTranscript = (file: string): void => {
  const fd = openSync(file, "r");

  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export const nativeSessionFile = (dir: string): string => {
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
    if (
      !(error instanceof Error && "code" in error && error.code === "EEXIST")
    ) {
      throw error;
    }
  }

  return filename;
};

export const allocateEndpoint = (dir: string) => {
  const name = `door-${randomUUID().slice(0, 8)}.sock`;
  const pointer = path.join(dir, "endpoint");
  const temporary = path.join(dir, `${name}.endpoint`);

  return {
    cleanup: () => {
      if (readPrivate(pointer) === name) {
        unlinkSync(pointer);
      }
    },
    path: path.join(dir, name),
    publish: () => {
      writeFileSync(temporary, name, { flag: "wx", mode: 0o600 });
      renameSync(temporary, pointer);
    },
  };
};

export const readEndpoint = (dir: string): string => {
  const name = readPrivate(path.join(dir, "endpoint"));

  if (!/^door-[a-f0-9]{8}\.sock$/u.test(name)) {
    throw new Error("Invalid T3 door endpoint");
  }

  return path.join(dir, name);
};
