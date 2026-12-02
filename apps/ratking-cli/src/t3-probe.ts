import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";

import { AgentName } from "@rat-king/ratking-client/name";
import type { T3ProbeReader } from "@rat-king/ratking-client/ratking";
import { ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import type { readProbeProjection } from "@rat-king/ratking-client/t3-projection";
import {
  Clock,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";

import { RelayFault, wakeCheck } from "./t3-wake.ts";

export const ProbeSeat = Schema.Struct({ name: AgentName, thread: ThreadId });

type Seat = typeof ProbeSeat.Type;

const Unpassed = Schema.Union([
  Schema.Struct({ status: Schema.Literal("skipped") }),
  Schema.Struct({ reason: Schema.String, status: Schema.Literal("fail") }),
]);

const Lease = Schema.Struct({
  expiresAt: Schema.String,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  status: Schema.Literal("pass"),
});

const ProbeVerdict = Schema.fromJsonString(
  Schema.Struct({
    ...ProbeSeat.fields,
    ok: Schema.Boolean,
    stages: Schema.Struct({
      admission: Schema.Union([
        Unpassed,
        Schema.Struct({
          postable: Schema.Literal(true),
          status: Schema.Literal("pass"),
          verified: Schema.Literal(true),
        }),
      ]),
      lease: Schema.Union([Unpassed, Lease]),
      projection: Schema.Union([
        Unpassed,
        Schema.Struct({
          archived: Schema.Literal(true),
          status: Schema.Literal("pass"),
        }),
      ]),
    }),
    version: Schema.Literal(1),
  })
);

type Verdict = typeof ProbeVerdict.Type;

type Stages = Verdict["stages"];

const skipped = { status: "skipped" } as const;

const failed = (reason: string) => ({ reason, status: "fail" }) as const;

const verdict = (seat: Seat, stages: Stages): Verdict => ({
  ...seat,
  ok:
    stages.lease.status === "pass" &&
    stages.projection.status === "pass" &&
    stages.admission.status === "pass",
  stages,
  version: 1,
});

export const probeUnavailable = (seat: Seat, reason: string) =>
  verdict(seat, {
    admission: skipped,
    lease: failed(reason),
    projection: skipped,
  });

type ReadProjection = ReturnType<typeof readProbeProjection>;

export const checkProbe = (
  seat: Seat,
  reader: T3ProbeReader,
  projection: ReadProjection,
  admit: (
    mail: Effect.Success<T3ProbeReader["specimen"]>,
    now: number
  ) => Effect.Effect<number, RelayFault>
) =>
  Effect.gen(function* evaluate() {
    const lease = yield* reader.lease.pipe(Effect.result);

    if (Result.isFailure(lease)) {
      return probeUnavailable(
        seat,
        "Relay could not confirm its live probe lease"
      );
    }

    const leasePassed = { ...lease.success, status: "pass" } as const;

    const projected = yield* projection.pipe(Effect.result);

    if (
      Result.isFailure(projected) ||
      projected.success === undefined ||
      projected.success.deleted_at !== null ||
      projected.success.archived_at === null
    ) {
      return verdict(seat, {
        admission: skipped,
        lease: leasePassed,
        projection: failed(
          "Expected an archived, non-deleted row in the T3 projection"
        ),
      });
    }

    const row = projected.success;

    const admission = yield* Effect.gen(function* admission() {
      const mail = yield* reader.specimen.pipe(
        Effect.mapError(
          () => new RelayFault({ reason: "Signed probe could not be opened" })
        )
      );

      if (!mail.verified) {
        return yield* new RelayFault({ reason: "Probe signer did not verify" });
      }

      const now = yield* Clock.currentTimeMillis;

      const quietMs = yield* admit(mail, now);

      const check = wakeCheck({
        now,
        projection: { ...row, archived_at: null },
        quietMs,
        thread: {
          ...row,
          archived: false,
          latestRunId: row.run_id,
          threadId: seat.thread,
        },
      });

      if (check === undefined) {
        return yield* new RelayFault({
          reason:
            "Projected run, pending requests or quiet time prevent a wake",
        });
      }

      return yield* reader.lease.pipe(
        Effect.mapError(
          () => new RelayFault({ reason: "Probe lease lost during admission" })
        )
      );
    }).pipe(Effect.result);

    return verdict(seat, {
      admission: Result.isFailure(admission)
        ? failed(admission.failure.reason)
        : { postable: true, status: "pass", verified: true },
      lease: leasePassed,
      projection: { archived: true, status: "pass" },
    });
  });

const maxBytes = 8192;

const socketFault = (reason: string) => new RelayFault({ reason });

const Request = Schema.fromJsonString(ProbeSeat);

const deadline = "15 seconds";

const privateSocketPath = (path: string) =>
  Effect.gen(function* validate() {
    const fs = yield* FileSystem.FileSystem;

    const paths = yield* Path.Path;

    const safe = yield* fs
      .lstat(paths.dirname(path))
      .pipe(
        Effect.mapError(() =>
          socketFault("Probe socket parent could not be inspected")
        )
      );

    if (
      !paths.isAbsolute(path) ||
      Buffer.byteLength(path) > 103 ||
      path.includes(String.fromCodePoint(0)) ||
      safe.type !== "Directory" ||
      Option.getOrUndefined(safe.uid) !== process.getuid?.() ||
      safe.mode % 0o100 !== 0
    ) {
      return yield* socketFault(
        "Probe socket needs an absolute path in a private, owned directory"
      );
    }

    return path;
  });

export const probeSocket = (
  path: string,
  handle: (seat: Seat) => Effect.Effect<Verdict>
) =>
  Effect.gen(function* listen() {
    const socketPath = yield* privateSocketPath(path);

    const context = yield* Effect.context();

    let connection: Socket | undefined;

    const server = createServer({ allowHalfOpen: true }, (socket) => {
      connection = socket;

      let request = "";

      const controller = new AbortController();

      socket.on("error", () => {
        socket.destroy();
      });

      socket.on("close", () => {
        connection = undefined;

        controller.abort();
      });

      socket.setTimeout(16_000, () => {
        socket.destroy();
      });

      socket.setEncoding("utf-8");

      socket.on("data", (data: string) => {
        request += data;

        if (Buffer.byteLength(request) > maxBytes) {
          socket.destroy();
        }
      });

      socket.once("end", () => {
        const decoded = Schema.decodeUnknownExit(Request)(request);

        if (Exit.isFailure(decoded)) {
          socket.destroy();

          return;
        }

        const seat = decoded.value;

        Effect.runForkWith(context)(
          handle(seat).pipe(
            Effect.timeoutOrElse({
              duration: "14 seconds",
              orElse: () =>
                Effect.succeed(probeUnavailable(seat, "Probe check timed out")),
            }),
            Effect.tap((result) =>
              Effect.sync(() => socket.end(`${JSON.stringify(result)}\n`))
            )
          ),
          { signal: controller.signal }
        );
      });
    });

    server.maxConnections = 1;

    return yield* Effect.acquireRelease(
      Effect.callback<null, RelayFault>((resume) => {
        server.on("error", () => {
          resume(Effect.fail(socketFault("Probe socket could not listen")));
        });

        server.listen(socketPath, () => {
          resume(Effect.succeed(null));
        });
      }),
      () =>
        Effect.sync(() => {
          connection?.destroy();

          server.close();
        })
    );
  });

export const requestProbe = (path: string, seat: Seat) =>
  privateSocketPath(path).pipe(
    Effect.flatMap((socketPath) =>
      Effect.callback<Verdict, RelayFault>((resume) => {
        const socket = createConnection(socketPath, () => {
          socket.end(JSON.stringify(seat));
        });

        let response = "";

        socket.setEncoding("utf-8");

        socket.on("error", () => {
          resume(Effect.fail(socketFault("Probe socket unavailable")));
        });

        socket.on("close", () => {
          resume(
            Effect.fail(socketFault("Probe socket closed without a verdict"))
          );
        });

        socket.on("data", (chunk: string) => {
          response += chunk;

          if (Buffer.byteLength(response) > maxBytes) {
            resume(Effect.fail(socketFault("Probe response too large")));
            socket.destroy();
          }
        });

        socket.on("end", () => {
          const decoded = Schema.decodeUnknownExit(ProbeVerdict)(response);

          if (
            Exit.isFailure(decoded) ||
            decoded.value.name !== seat.name ||
            decoded.value.thread !== seat.thread
          ) {
            resume(Effect.fail(socketFault("Invalid probe response")));

            return;
          }

          resume(Effect.succeed(decoded.value));
        });

        return Effect.sync(() => {
          socket.destroy();
        });
      })
    ),
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () => Effect.fail(socketFault("Probe socket timed out")),
    }),
    Effect.match({
      onFailure: (error) => probeUnavailable(seat, error.reason),
      onSuccess: (value) => value,
    })
  );
