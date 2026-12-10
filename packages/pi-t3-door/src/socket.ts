import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";

import { Effect, Schema } from "effect";

import { DoorFailure } from "./adapter.ts";
import { Request, SocketReply } from "./contract.ts";
import { allocateEndpoint, readEndpoint } from "./host.ts";

const limit = 4096;

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Request));

const decodeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(SocketReply)
);

const readLine = (socket: Socket, read: (line: string) => void): void => {
  let buffer = "";

  socket.setEncoding("utf-8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;

    if (Buffer.byteLength(buffer) > limit) {
      socket.destroy(new Error("T3 door socket frame is too large"));

      return;
    }

    const newline = buffer.indexOf("\n");

    if (newline !== -1) {
      socket.removeAllListeners("data");
      read(buffer.slice(0, newline));
    }
  });
};

const encode = (
  message: typeof SocketReply.Type | typeof Request.Type
): string => `${JSON.stringify(message)}\n`;

const unavailable = SocketReply.cases.Unavailable.make({});

export const serveDoor = (
  dir: string,
  handle: (request: typeof Request.Type) => typeof SocketReply.Type | undefined,
  grant?: (
    request: typeof Request.cases.CountersignUse.Type
  ) => Effect.Effect<boolean>
): Effect.Effect<() => void, DoorFailure> =>
  Effect.callback((resume) => {
    const failure = Effect.fail(
      new DoorFailure({
        reason:
          "Could not bind the Switchboard Unix socket; check stateDir ownership, mode and path length",
      })
    );

    let endpoint;

    try {
      endpoint = allocateEndpoint(dir);
    } catch {
      resume(failure);

      return Effect.void;
    }

    const sockets = new Set<Socket>();

    const server = createServer((socket) => {
      const controller = new AbortController();

      sockets.add(socket);
      socket.on("error", () => {
        socket.destroy();
      });
      socket.on("close", () => {
        controller.abort();
        sockets.delete(socket);
      });
      readLine(socket, (line) => {
        try {
          const request = decodeRequest(line);

          if (Schema.is(Request.cases.CountersignUse)(request)) {
            if (grant === undefined) {
              socket.end(encode(unavailable));

              return;
            }

            Effect.runFork(
              grant(request).pipe(
                Effect.timeout("30 seconds"),
                Effect.matchCause({
                  onFailure: () => unavailable,
                  onSuccess: (allowed) =>
                    allowed
                      ? SocketReply.cases.CountersignAccepted.make({})
                      : unavailable,
                }),
                Effect.tap((response) =>
                  Effect.sync(() => {
                    socket.end(encode(response));
                  })
                )
              ),
              { signal: controller.signal }
            );

            return;
          }

          const run = Effect.gen(function* run() {
            for (;;) {
              const result = yield* Effect.sync(() => handle(request));

              if (result !== undefined) {
                socket.end(encode(result));

                return;
              }

              yield* Effect.sleep("150 millis");
            }
          }).pipe(Effect.timeout("30 minutes"));

          Effect.runFork(
            run.pipe(
              Effect.catchCause(() => Effect.sync(() => socket.destroy()))
            ),
            { signal: controller.signal }
          );
        } catch {
          socket.end(encode(unavailable));
        }
      });
    });

    const fail = () => {
      resume(failure);
    };

    const close = () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      server.close();
      endpoint.cleanup();
    };

    server.once("error", fail);
    server.listen(endpoint.path, () => {
      try {
        endpoint.publish();
        resume(Effect.succeed(close));
      } catch {
        try {
          close();
        } finally {
          fail();
        }
      }
    });

    return Effect.sync(close);
  });

export const callDoor = (
  dir: string,
  request: typeof Request.Type
): Effect.Effect<typeof SocketReply.Type, DoorFailure> => {
  const failure = new DoorFailure({
    reason: "Switchboard bridge is unreachable; the message is queued locally",
  });

  return Effect.try({
    catch: () => failure,
    try: () => readEndpoint(dir),
  }).pipe(
    Effect.flatMap((path) =>
      Effect.callback<typeof SocketReply.Type, DoorFailure>((resume) => {
        const socket = createConnection(path);

        const fail = () => {
          resume(Effect.fail(failure));
        };

        socket.on("error", fail);
        socket.on("close", fail);
        socket.on("connect", () => {
          socket.write(encode(request));
        });
        readLine(socket, (line) => {
          try {
            resume(Effect.succeed(decodeReply(line)));
          } catch {
            resume(
              Effect.fail(
                new DoorFailure({
                  reason: "Switchboard socket returned an invalid receipt",
                })
              )
            );
          } finally {
            socket.destroy();
          }
        });

        return Effect.sync(() => socket.destroy()).pipe(Effect.asVoid);
      })
    ),
    Effect.timeoutOrElse({
      duration: "30 minutes",
      orElse: () => Effect.fail(failure),
    })
  );
};
