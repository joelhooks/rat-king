import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const Handler = Schema.Struct({
  Path: Schema.optionalKey(Schema.String),
  Proxy: Schema.optionalKey(Schema.String),
  Text: Schema.optionalKey(Schema.String),
});

const WebServer = Schema.Struct({
  Handlers: Schema.optionalKey(Schema.Record(Schema.String, Handler)),
});

const TcpPort = Schema.Struct({
  HTTP: Schema.optionalKey(Schema.Boolean),
  HTTPS: Schema.optionalKey(Schema.Boolean),
  TCPForward: Schema.optionalKey(Schema.String),
  TerminateTLS: Schema.optionalKey(Schema.String),
});

const ServeLayer = Schema.Struct({
  AllowFunnel: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  TCP: Schema.optionalKey(Schema.Record(Schema.String, TcpPort)),
  Web: Schema.optionalKey(Schema.Record(Schema.String, WebServer)),
});

export const ServeStatus = Schema.Struct({
  ...ServeLayer.fields,
  Foreground: Schema.optionalKey(Schema.Record(Schema.String, ServeLayer)),
});

export interface Exposure {
  readonly exposure: "public" | "tailnet" | "unmapped" | "unknown";
  readonly paths: readonly string[];
}

const portOf = (publicUrl: URL) =>
  publicUrl.port === "" ? "443" : publicUrl.port;

export const serveKey = (publicUrl: URL) =>
  `${publicUrl.hostname}:${portOf(publicUrl)}`;

export const exposureOf = (
  status: typeof ServeStatus.Type,
  publicUrl: URL
): Exposure => {
  const key = serveKey(publicUrl);

  const port = portOf(publicUrl);

  const layers = [status, ...Object.values(status.Foreground ?? {})];

  const handlers = layers.flatMap((layer) =>
    Object.keys(layer.Web?.[key]?.Handlers ?? {})
  );

  const https = layers.some((layer) => layer.TCP?.[port]?.HTTPS === true);

  if (!https || handlers.length === 0) {
    return { exposure: "unmapped", paths: [] };
  }

  return {
    exposure: layers.some((layer) => layer.AllowFunnel?.[key] === true)
      ? "public"
      : "tailnet",
    paths: [...new Set(handlers)].toSorted(),
  };
};

export const decodeServeStatus = (text: string, publicUrl: URL): Exposure =>
  Option.match(
    Schema.decodeUnknownOption(Schema.fromJsonString(ServeStatus))(text),
    {
      onNone: () => ({ exposure: "unknown", paths: [] }),
      onSome: (status) => exposureOf(status, publicUrl),
    }
  );

const unknown: Exposure = { exposure: "unknown", paths: [] };

export const readExposure = (tailscale: string, publicUrl: URL) =>
  Effect.gen(function* read() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(tailscale, ["serve", "status", "--json"])
    );

    const result = yield* Effect.all(
      {
        code: handle.exitCode,
        stderr: Stream.runDrain(handle.stderr),
        stdout: Stream.runCollect(handle.stdout),
      },
      { concurrency: "unbounded" }
    );

    return Number(result.code) === 0
      ? decodeServeStatus(
          Buffer.concat(result.stdout).toString("utf-8"),
          publicUrl
        )
      : unknown;
  }).pipe(
    Effect.scoped,
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => unknown)
  );
