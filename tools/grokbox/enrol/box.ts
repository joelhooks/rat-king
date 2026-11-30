// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off globalDate:off -- Box-side rebuild runs as one bundled Node script on a machine with nothing else installed.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { IncomingMessage, request } from "node:http";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { setTimeout as pause } from "node:timers/promises";

import { Option, Schema } from "effect";

import { secretName } from "../../../packages/ratking-client/src/name.ts";
import { addSecret, leaseSecret } from "../private-store.ts";
import { EnrolResponse, PROBE_HEADER, Refusal } from "./contract.ts";
import type { EnrolResponseValue } from "./contract.ts";
import { documentFor } from "./rotation.ts";

export class StepError extends Error {
  readonly step: string;

  constructor(step: string, reason: string) {
    super(reason);

    this.name = "StepError";

    this.step = step;
  }
}

const fail = (step: string, reason: string): never => {
  throw new StepError(step, reason);
};

export type Route =
  | { readonly mode: "direct" }
  | { readonly mode: "proxy"; readonly proxy: string };

export const proxyCandidates = (
  env: Readonly<Record<string, string | undefined>>
) => [
  ...new Set(
    [
      env.http_proxy,
      env.HTTP_PROXY,
      env.ALL_PROXY,
      env.all_proxy,
      "http://127.0.0.1:1055",
    ].filter(
      (value): value is string =>
        value !== undefined && /^http:\/\/[^\s/]+\/?$/u.test(value)
    )
  ),
];

export interface Answer {
  readonly status: number;
  readonly body: string;
  readonly marked: boolean;
}

export const send = async (
  url: string,
  route: Route,
  method: "GET" | "POST",
  body?: string,
  timeoutMs = 15_000
): Promise<Answer> => {
  const target = new URL(url);

  const via = route.mode === "proxy" ? new URL(route.proxy) : target;

  const headers =
    body === undefined
      ? { host: target.host }
      : {
          "content-length": Buffer.byteLength(body),
          "content-type": "application/json",
          host: target.host,
        };

  const call = request({
    headers,
    hostname: via.hostname,
    method,
    path:
      route.mode === "proxy"
        ? target.href
        : `${target.pathname}${target.search}`,
    port: via.port === "" ? 80 : Number(via.port),
    signal: AbortSignal.timeout(timeoutMs),
  });

  call.end(body);

  const events: unknown[] = await once(call, "response");

  const [response] = events;

  if (!(response instanceof IncomingMessage)) {
    return fail("http", "no response");
  }

  return {
    body: await readText(response),
    marked: response.headers[PROBE_HEADER] === "1",
    status: response.statusCode ?? 0,
  };
};

export const reaches = async (url: string, route: Route) => {
  try {
    const answer = await send(url, route, "GET", undefined, 8000);

    return answer.status === 204 && answer.marked;
  } catch {
    return false;
  }
};

export const detectRoute = async (
  server: string,
  candidates: readonly string[],
  probe: (url: string, route: Route) => Promise<boolean> = reaches
): Promise<Route | undefined> => {
  const url = `${server}/probe`;

  const routes: Route[] = [
    { mode: "direct" },
    ...candidates.map((proxy): Route => ({ mode: "proxy", proxy })),
  ];

  const reached = await Promise.all(
    routes.map(async (route) => await probe(url, route))
  );

  return routes[reached.indexOf(true)];
};

export const launchEnv = (route: Route): Readonly<Record<string, string>> =>
  route.mode === "proxy"
    ? {
        HTTPS_PROXY: route.proxy,
        HTTP_PROXY: route.proxy,
        NODE_USE_ENV_PROXY: "1",
      }
    : {};

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const wrapperScript = (options: {
  readonly env: Readonly<Record<string, string>>;
  readonly exec: readonly string[];
  readonly pidFile?: string;
}) =>
  [
    "#!/bin/sh",
    ...Object.entries(options.env)
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, value]) => `export ${key}=${quote(value)}`),
    ...(options.pidFile === undefined
      ? []
      : [`printf '%s\\n' "$$" > ${quote(options.pidFile)}`]),
    `exec ${options.exec.map(quote).join(" ")} "$@"`,
    "",
  ].join("\n");

export interface ProcessEntry {
  readonly pid: number;
  readonly uid: number;
  readonly argv: readonly string[];
}

const kitPatterns = [
  /apps\/ratking-cli\/bin\//u,
  /tools\/grokbox\//u,
  /(?:^|[\s/])ratking(?:\.mjs|\.ts)(?:\s|$)/u,
  /ratking-citizen/u,
  /wake[-_]bridge/u,
];

const sparedPatterns = [
  /ratking-mcp/u,
  /tailscale/u,
  /(?:^|\/)ensure\.sh(?:\s|$)/u,
];

export const staleProcesses = (
  processes: readonly ProcessEntry[],
  options: {
    readonly uid: number;
    readonly keep: string;
    readonly spare: ReadonlySet<number>;
  }
) =>
  processes.filter((entry) => {
    const line = entry.argv.join(" ");

    return (
      entry.uid === options.uid &&
      !options.spare.has(entry.pid) &&
      !line.includes(options.keep) &&
      !sparedPatterns.some((pattern) => pattern.test(line)) &&
      kitPatterns.some((pattern) => pattern.test(line))
    );
  });

const statusField = (procRoot: string, pid: string, field: string) => {
  const status = readFileSync(path.join(procRoot, pid, "status"), "utf-8");

  const match = new RegExp(`^${field}:\\s+(?<value>\\d+)`, "mu").exec(status);

  return Number(match?.groups?.value ?? "-1");
};

const readProcesses = (procRoot: string): ProcessEntry[] =>
  readdirSync(procRoot)
    .filter((entry) => /^\d+$/u.test(entry))
    .flatMap((entry) => {
      try {
        const argv = readFileSync(
          path.join(procRoot, entry, "cmdline"),
          "utf-8"
        )
          .split("\0")
          .filter((part) => part.length > 0);

        return argv.length === 0
          ? []
          : [
              {
                argv,
                pid: Number(entry),
                uid: statusField(procRoot, entry, "Uid"),
              },
            ];
      } catch {
        return [];
      }
    });

const ancestors = (procRoot: string, pid: number) => {
  const spare = new Set<number>([pid]);

  let current = pid;

  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    try {
      current = statusField(procRoot, String(current), "PPid");

      spare.add(current);
    } catch {
      break;
    }
  }

  return spare;
};

const signal = (pid: number, name: NodeJS.Signals | 0) => {
  try {
    process.kill(pid, name);

    return true;
  } catch {
    return false;
  }
};

const settle = async (pids: readonly number[]) => {
  if (pids.length === 0) {
    return;
  }

  for (const pid of pids) {
    signal(pid, "SIGTERM");
  }

  await pause(1500);

  for (const pid of pids.filter((candidate) => signal(candidate, 0))) {
    signal(pid, "SIGKILL");
  }
};

const writePrivate = (file: string, text: string, mode: number) => {
  const temp = `${file}.next`;

  writeFileSync(temp, text, { mode });

  chmodSync(temp, mode);

  renameSync(temp, file);
};

const PrivateJwk = Schema.Struct({
  crv: Schema.String,
  d: Schema.String,
  kty: Schema.String,
  x: Schema.String,
  y: Schema.String,
});

const PrivateKeys = Schema.Struct({
  agreement: PrivateJwk,
  signing: PrivateJwk,
});

type PrivateKeysValue = typeof PrivateKeys.Type;

const generate = async (name: "ECDSA" | "ECDH") => {
  const pair = await crypto.subtle.generateKey(
    { name, namedCurve: "P-256" },
    true,
    name === "ECDSA" ? ["sign", "verify"] : ["deriveBits"]
  );

  return await crypto.subtle.exportKey("jwk", pair.privateKey);
};

const publicOf = (key: typeof PrivateJwk.Type) => ({
  crv: "P-256" as const,
  kty: "EC" as const,
  x: key.x,
  y: key.y,
});

const loadKeys = async (file: string, fresh: boolean) => {
  if (!fresh && existsSync(file)) {
    return Schema.decodeUnknownSync(Schema.fromJsonString(PrivateKeys))(
      readFileSync(file, "utf-8")
    );
  }

  if (existsSync(file)) {
    renameSync(file, `${file}.retired-${Date.now()}`);
  }

  const keys = Schema.decodeUnknownSync(PrivateKeys)({
    agreement: await generate("ECDH"),
    signing: await generate("ECDSA"),
  });

  writePrivate(file, JSON.stringify(keys), 0o600);

  return keys;
};

export interface RebuildOptions {
  readonly server: string;
  readonly kit: string;
  readonly node: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly procRoot: string;
}

type Enrolled =
  | { readonly kind: "enrolled"; readonly value: EnrolResponseValue }
  | {
      readonly kind: "refused";
      readonly error: string;
      readonly reason: string;
    };

const enrolWith = async (
  server: string,
  route: Route,
  keys: PrivateKeysValue
): Promise<Enrolled> => {
  let answer: Answer;

  try {
    answer = await send(
      `${server}/enrol`,
      route,
      "POST",
      JSON.stringify({
        agreement: publicOf(keys.agreement),
        signing: publicOf(keys.signing),
      }),
      90_000
    );
  } catch (error) {
    return fail("enrol", `enrol service unreachable (${String(error)})`);
  }

  if (answer.status === 200) {
    return {
      kind: "enrolled",
      value: Schema.decodeUnknownSync(Schema.fromJsonString(EnrolResponse))(
        answer.body
      ),
    };
  }

  return Option.match(
    Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))(answer.body),
    {
      onNone: () => fail("enrol", `HTTP ${answer.status}`),
      onSome: (refusal) => ({
        error: refusal.error,
        kind: "refused" as const,
        reason: refusal.reason,
      }),
    }
  );
};

const enrolOnce = async (server: string, route: Route, keyFile: string) => {
  const keys = await loadKeys(keyFile, false);

  const first = await enrolWith(server, route, keys);

  if (first.kind === "refused" && first.error === "KeyRetired") {
    const fresh = await loadKeys(keyFile, true);

    return { enrolled: await enrolWith(server, route, fresh), keys: fresh };
  }

  return { enrolled: first, keys };
};

const DirectoryFile = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Json)
);

const installIdentity = (
  root: string,
  enrolled: EnrolResponseValue,
  keys: PrivateKeysValue
) => {
  const identity = JSON.stringify({
    agreement: keys.agreement,
    did: enrolled.did,
    signing: keys.signing,
  });

  const secret = secretName(enrolled.name);

  if (!existsSync(path.join(root, "secrets", secret))) {
    addSecret(secret, identity);
  } else if (leaseSecret(secret) !== identity) {
    fail(
      "install",
      `a different key is already stored for ${enrolled.name}; ask the desk`
    );
  }

  const directoryFile = path.join(root, "state", "directory.json");

  const known = existsSync(directoryFile)
    ? Option.getOrElse(
        Schema.decodeUnknownOption(DirectoryFile)(
          readFileSync(directoryFile, "utf-8")
        ),
        () => ({})
      )
    : {};

  writePrivate(
    directoryFile,
    JSON.stringify({
      ...known,
      [enrolled.name]: {
        did: enrolled.did,
        document: documentFor(enrolled.did, {
          agreement: publicOf(keys.agreement),
          signing: publicOf(keys.signing),
        }),
      },
    }),
    0o600
  );
};

const installLaunchers = (
  options: RebuildOptions,
  root: string,
  route: Route,
  enrolled: EnrolResponseValue
) => {
  const bin = path.join(options.home, ".local/bin");

  const secretsDir = path.join(root, "secrets");

  const secrets = path.join(bin, "ratking-secrets");

  const config = path.join(root, "pi.json");

  writePrivate(
    secrets,
    wrapperScript({
      env: { RATKING_SECRETS_DIR: secretsDir },
      exec: [options.node, path.join(options.kit, "secrets.mjs")],
    }),
    0o700
  );

  writePrivate(
    config,
    `${JSON.stringify(
      {
        ...enrolled.config,
        secretsCommand: secrets,
        state: path.join(root, "state"),
      },
      null,
      2
    )}\n`,
    0o600
  );

  const clientEnv = {
    ...launchEnv(route),
    RATKING_CONFIG: config,
    RATKING_SECRETS_DIR: secretsDir,
  };

  writePrivate(
    path.join(bin, "ratking-mcp-grokbot"),
    wrapperScript({
      env: clientEnv,
      exec: [
        options.node,
        path.join(options.kit, "ratking-mcp.mjs"),
        "--as",
        enrolled.name,
      ],
      pidFile: path.join(root, "pids", "ratking-mcp.pid"),
    }),
    0o700
  );

  const cli = path.join(bin, "ratking-grokbot");

  writePrivate(
    cli,
    wrapperScript({
      env: { ...clientEnv, RATKING_NAME: enrolled.name },
      exec: [options.node, path.join(options.kit, "ratking.mjs")],
    }),
    0o700
  );

  return cli;
};

const InboxPage = Schema.fromJsonString(
  Schema.Struct({
    hasMore: Schema.optionalKey(Schema.Boolean),
    messages: Schema.Array(Schema.Unknown),
    throughSeq: Schema.Int,
    unreadable: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  })
);

export type InboxPageValue = typeof InboxPage.Type;

export const countUnread = (
  peek: (after: number) => InboxPageValue,
  maxPages = 200
) => {
  let after = 0;

  let unread = 0;

  for (let pages = 0; pages < maxPages; pages += 1) {
    const page = peek(after);

    unread += page.messages.length + (page.unreadable?.length ?? 0);

    if (page.hasMore !== true || page.throughSeq <= after) {
      return unread;
    }

    after = page.throughSeq;
  }

  return fail("inbox", `more than ${maxPages} inbox pages`);
};

const last = (output: string) => output.trim().split("\n").at(-1) ?? "";

const unreadCount = (cli: string, options: RebuildOptions) =>
  countUnread((after) => {
    const inbox = spawnSync(
      cli,
      ["inbox", "--json", "--after", String(after)],
      {
        encoding: "utf-8",
        env: { HOME: options.home, PATH: options.env.PATH ?? "/usr/bin:/bin" },
        timeout: 90_000,
      }
    );

    if (inbox.status !== 0) {
      return fail(
        "inbox",
        last(`${inbox.stdout}\n${inbox.stderr}`).slice(0, 300) || "failed"
      );
    }

    return Option.getOrElse(
      Schema.decodeUnknownOption(InboxPage)(last(inbox.stdout)),
      () => fail("inbox", "inbox answered without a message list")
    );
  });

const routeLabel = (route: Route) =>
  route.mode === "direct"
    ? "direct, mode tun"
    : `proxy ${route.proxy}, mode userspace`;

export const rebuild = async (options: RebuildOptions) => {
  const root =
    options.env.GROKBOX_HOME ??
    path.join(options.home, ".local/share/rat-king");

  for (const dir of ["", "secrets", "pids", "state"]) {
    mkdirSync(path.join(root, dir), { mode: 0o700, recursive: true });
  }

  mkdirSync(path.join(options.home, ".local/bin"), {
    mode: 0o700,
    recursive: true,
  });

  chmodSync(root, 0o700);

  process.env.RATKING_SECRETS_DIR = path.join(root, "secrets");

  const route =
    (await detectRoute(options.server, proxyCandidates(options.env))) ??
    fail(
      "route",
      "no route to the enrol service, direct or through a local proxy"
    );

  const stale = staleProcesses(readProcesses(options.procRoot), {
    keep: options.kit,
    spare: ancestors(options.procRoot, process.pid),
    uid: process.getuid?.() ?? -1,
  });

  await settle(stale.map((entry) => entry.pid));

  const { enrolled, keys } = await enrolOnce(
    options.server,
    route,
    path.join(root, "box-key.json")
  );

  if (enrolled.kind === "refused") {
    return fail("enrol", `${enrolled.error}: ${enrolled.reason}`);
  }

  installIdentity(root, enrolled.value, keys);

  const unread = unreadCount(
    installLaunchers(options, root, route, enrolled.value),
    options
  );

  const forwarding =
    enrolled.value.forwarding === "ok"
      ? ""
      : `; forwarding pending: ${enrolled.value.forwarding}`;

  return `working: ${enrolled.value.alias} inbox ${unread} unread (row ${enrolled.value.name}, route ${routeLabel(route)}, ${process.arch}, stopped ${stale.length} stale)${forwarding}`;
};

const flag = (args: readonly string[], name: string) => {
  const index = args.indexOf(`--${name}`);

  return (
    (index === -1 ? undefined : args[index + 1]) ??
    fail("usage", `missing --${name}`)
  );
};

export const main = async (args: readonly string[]) => {
  try {
    if (args[0] !== "rebuild") {
      fail(
        "usage",
        "box.mjs rebuild --server <url> --kit <dir> --node <path> --commit <sha>"
      );
    }

    const line = await rebuild({
      env: process.env,
      home: process.env.HOME ?? fail("usage", "HOME is unset"),
      kit: flag(args, "kit"),
      node: flag(args, "node"),
      procRoot: process.env.GROKBOX_PROC ?? "/proc",
      server: flag(args, "server"),
    });

    process.stdout.write(`${line}\n`);
  } catch (error) {
    const step = error instanceof StepError ? error.step : "rebuild";

    const reason = error instanceof Error ? error.message : String(error);

    process.stdout.write(
      `failed: ${step}: ${reason.split("\n")[0]?.slice(0, 300) ?? ""}\n`
    );

    process.exitCode = 1;
  }
};
