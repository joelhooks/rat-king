import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const Handler = Schema.Struct({ Proxy: Schema.optionalKey(Schema.String) });

const WebEntry = Schema.Struct({
  Handlers: Schema.optionalKey(Schema.Record(Schema.String, Handler)),
});

const ServeStatus = Schema.Struct({
  AllowFunnel: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  Web: Schema.optionalKey(Schema.Record(Schema.String, WebEntry)),
});

export interface Exposure {
  readonly exposure: "public" | "tailnet" | "unmapped" | "unknown";
  readonly paths: readonly string[];
}

export const serveKey = (publicUrl: URL) =>
  `${publicUrl.hostname}:${publicUrl.port === "" ? "443" : publicUrl.port}`;

export const exposureOf = (
  status: typeof ServeStatus.Type,
  publicUrl: URL
): Exposure => {
  const key = serveKey(publicUrl);

  const web = status.Web?.[key];

  if (web === undefined) {
    return { exposure: "unmapped", paths: [] };
  }

  return {
    exposure: status.AllowFunnel?.[key] === true ? "public" : "tailnet",
    paths: Object.keys(web.Handlers ?? {}).toSorted(),
  };
};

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

    if (Number(result.code) !== 0) {
      return unknown;
    }

    const status = Schema.decodeUnknownOption(
      Schema.fromJsonString(ServeStatus)
    )(Buffer.concat(result.stdout).toString("utf-8"));

    return Option.match(status, {
      onNone: () => unknown,
      onSome: (decoded) => exposureOf(decoded, publicUrl),
    });
  }).pipe(
    Effect.scoped,
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => unknown)
  );
