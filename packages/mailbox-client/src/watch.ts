import * as Defs from "@rat-king/lexicon/defs";
import * as Subscribe from "@rat-king/lexicon/mailbox.subscribe";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Option,
  Predicate,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Socket } from "effect/socket";

import { base64url, serviceToken } from "./auth.ts";
import { clientError, MailboxClientError } from "./error.ts";
import { signingFor } from "./identity.ts";
import type { Batch, ClientConfig, LeaseFence } from "./mailbox.ts";

export class WebSocketPort extends Context.Service<
  WebSocketPort,
  {
    readonly connect: (url: string) => Socket.WebSocketLike;
  }
>()("@rat-king/mailbox-client/WebSocketPort") {}

const socketError = (error: Socket.SocketError) => {
  if (Predicate.isTagged(error.reason, "SocketCloseError")) {
    if (error.reason.code === 4409) {
      return new MailboxClientError({
        error: "LeaseMismatch",
        reason: "Mailbox subscription lease changed",
      });
    }

    if (error.reason.code === 4401) {
      return new MailboxClientError({
        error: "AuthRequired",
        reason: "Mailbox subscription authentication refused",
      });
    }
  }

  return new MailboxClientError({
    error: "SocketDisconnected",
    reason: "Mailbox subscription disconnected",
  });
};

const socketRetry =
  (observer?: (error: MailboxClientError) => Effect.Effect<void>) =>
  (error: MailboxClientError) =>
    error.error === "SocketDisconnected"
      ? (observer?.(error) ?? Effect.void)
      : Effect.void;

const NOTICE_GRACE_MS = 5000;

const PINGS_UNANSWERED = 2;

const PING_FRAME = JSON.stringify({
  $type: "sh.mschf.ratking.mailbox.subscribe#ping",
});

const Pong = Schema.Struct({
  $type: Schema.Literal("sh.mschf.ratking.mailbox.subscribe#pong"),
  seq: Schema.Int,
});

const Frame = Schema.fromJsonString(Schema.Union([Pong, Subscribe.Notice]));

type Asked = "ping" | "quiet" | "renewal";

export interface Unannounced {
  readonly asked: Asked;
  readonly connectedMs: number;
  readonly waitedMs: number;
}

export interface Recheck {
  readonly ask: Effect.Effect<Asked>;
  readonly missed: (
    error: MailboxClientError
  ) => Effect.Effect<void, MailboxClientError>;
  readonly silent: (connectedMs: number) => Effect.Effect<void>;
  readonly unannounced: (found: Unannounced) => Effect.Effect<void>;
}

const recordedAt = (event: Batch["events"][number] | undefined) =>
  Schema.is(Defs.MessageEvent)(event)
    ? Date.parse(event.receipt.recordedAt ?? "")
    : Number.NaN;

export const watch = (
  config: ClientConfig,
  poll: (afterSeq: number) => Effect.Effect<Batch, MailboxClientError>,
  afterSeq: number,
  fence: LeaseFence,
  onRetry?: (error: MailboxClientError) => Effect.Effect<void>,
  idlePollInterval?: Duration.Input,
  recheck?: Recheck
): Stream.Stream<Batch, MailboxClientError> =>
  Stream.suspend(() => {
    let checkpoint = afterSeq;
    let connections = 0;

    const connection = Stream.unwrap(
      Effect.gen(function* connect() {
        if (connections > 0) {
          yield* config.onRetryMetric?.("consumeReconnect") ?? Effect.void;
        }

        connections += 1;
        const connectedAt = yield* Clock.currentTimeMillis;

        if (fence.did !== config.identity.did) {
          return yield* new MailboxClientError({
            reason: "Watch fence DID differs from recipient",
          });
        }

        const params = yield* Schema.decodeUnknownEffect(
          Schema.toType(Subscribe.Params)
        )({
          generation: fence.generation,
          leaseId: fence.leaseId,
          recipientDid: config.identity.did,
        }).pipe(Effect.mapError(clientError));

        const url = new URL(Subscribe.Method.path, config.endpoint);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

        for (const [name, value] of yield* Subscribe.encodeParams(params).pipe(
          Effect.mapError(clientError)
        )) {
          url.searchParams.set(name, value);
        }

        const port = yield* Effect.serviceOption(WebSocketPort);

        const socket = yield* Socket.fromWebSocket(
          Effect.acquireRelease(
            Effect.try({
              catch: (cause) =>
                new Socket.SocketError({
                  reason: new Socket.SocketOpenError({
                    cause,
                    kind: "Unknown",
                  }),
                }),
              try: () =>
                Option.isSome(port)
                  ? port.value.connect(url.href)
                  : new globalThis.WebSocket(url.href),
            }),
            (ws) =>
              Effect.sync(() => {
                ws.close(1000);
              })
          ),
          { highWaterMark: 65_536 }
        );

        const reader = yield* socket.reader.pipe(Effect.mapError(socketError));
        const writer = yield* socket.writer;
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const token = yield* serviceToken(
          {
            aud: config.serviceDid.replace(/(?:#mailbox)?$/u, "#mailbox"),
            exp: now + 60,
            iat: now,
            iss: config.identity.did,
            jti: base64url(crypto.getRandomValues(new Uint8Array(16))),
            lxm: Subscribe.Method.nsid,
          },
          yield* signingFor(config.identity).pipe(Effect.mapError(clientError))
        ).pipe(Effect.mapError(clientError));

        const auth = yield* Schema.encodeEffect(Subscribe.Auth)({
          $type: "sh.mschf.ratking.mailbox.subscribe#auth",
          token,
        }).pipe(Effect.mapError(clientError));

        yield* writer
          .write(JSON.stringify(auth))
          .pipe(Effect.mapError(socketError));

        let answersPing = false;
        let pinged = false;
        let unanswered = 0;

        const lineError = (error: Socket.SocketError) => {
          const failure = socketError(error);

          return pinged && failure.error === "AuthRequired"
            ? new MailboxClientError({
                error: "SocketDisconnected",
                reason: "Mailbox closed the line after a ping",
              })
            : failure;
        };

        const hear = Effect.gen(function* hear() {
          const frames = yield* reader.pull.pipe(Effect.mapError(lineError));
          let noticed = false;
          let newest = 0;

          for (const frame of frames) {
            const heard = yield* Schema.decodeUnknownEffect(Frame)(
              Schema.is(Schema.String)(frame)
                ? frame
                : new TextDecoder().decode(frame)
            ).pipe(Effect.mapError(clientError));

            if (Schema.is(Pong)(heard)) {
              newest = Math.max(newest, heard.seq);
            } else {
              noticed = true;
              answersPing ||= heard.answersPing === true;
            }
          }

          unanswered = 0;

          return { newest, noticed };
        });

        const receiveNotice = hear.pipe(
          Effect.repeat({ until: ({ noticed }) => noticed }),
          Effect.asVoid
        );

        const ping = Effect.gen(function* ping() {
          if (unanswered === PINGS_UNANSWERED) {
            const givenUpAt = yield* Clock.currentTimeMillis;
            yield* recheck?.silent(givenUpAt - connectedAt) ?? Effect.void;

            return yield* new MailboxClientError({
              error: "SocketDisconnected",
              reason: "Mailbox left the last pings unanswered",
            });
          }

          unanswered += 1;
          pinged = true;

          return yield* writer
            .write(PING_FRAME)
            .pipe(Effect.mapError(lineError));
        });

        const hearOrPing = (interval: Duration.Input) =>
          Effect.gen(function* listen() {
            while (true) {
              const heard = yield* hear.pipe(Effect.timeoutOption(interval));

              if (Option.isNone(heard)) {
                if (!answersPing || recheck === undefined) {
                  return Option.none<Asked>();
                }

                yield* ping;
              } else if (heard.value.noticed) {
                return Option.none<Asked>();
              } else if (heard.value.newest > checkpoint) {
                return Option.some<Asked>("ping");
              }
            }
          });

        const noticed =
          idlePollInterval === undefined
            ? receiveNotice.pipe(Effect.as(Option.none<Asked>()))
            : hearOrPing(idlePollInterval);

        yield* noticed;

        const due =
          recheck === undefined
            ? noticed
            : Effect.raceFirst(noticed, Effect.asSome(recheck.ask));

        const confirm = (found: Unannounced) =>
          receiveNotice.pipe(
            Effect.timeoutOption(NOTICE_GRACE_MS),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  (recheck?.unannounced(found) ?? Effect.void).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new MailboxClientError({
                          error: "SocketDisconnected",
                          reason: "Mail arrived without a notice",
                        })
                      )
                    )
                  ),
                onSome: () => Effect.succeedNone,
              })
            )
          );

        const quietly = Effect.fnUntraced(function* quietly(
          asking: Effect.Effect<Batch, MailboxClientError>
        ) {
          const answer = yield* Effect.result(asking);

          if (Result.isSuccess(answer)) {
            return Option.some(answer.success);
          }

          yield* recheck?.missed(answer.failure) ?? Effect.void;

          return Option.none<Batch>();
        });

        let catchUp = true;
        let unannounced = Option.none<Unannounced>();
        let polledAt = connectedAt;

        return Stream.fromEffectRepeat(
          Effect.gen(function* nextBatch() {
            let asked = Option.none<Asked>();
            let answer = Option.none<Batch>();
            let askedAt = polledAt;

            while (Option.isNone(answer)) {
              if (!catchUp) {
                asked = yield* Option.match(unannounced, {
                  onNone: () => due,
                  onSome: confirm,
                });
                unannounced = Option.none();
              }

              askedAt = yield* Clock.currentTimeMillis;

              const asking = poll(checkpoint);

              answer = yield* Option.contains(asked, "quiet")
                ? quietly(asking)
                : Effect.asSome(asking);
            }

            const batch = answer.value;

            if (Option.isSome(asked) && batch.events.length > 0) {
              const recorded = recordedAt(batch.events[0]);

              unannounced = Option.some({
                asked: asked.value,
                connectedMs: askedAt - connectedAt,
                waitedMs:
                  askedAt -
                  (recorded > polledAt && recorded <= askedAt
                    ? recorded
                    : polledAt),
              });
            }

            polledAt = askedAt;
            catchUp = batch.hasMore === true;

            return batch;
          })
        );
      })
    );

    return connection.pipe(
      Stream.tap((batch) =>
        Effect.sync(() => {
          checkpoint = batch.throughSeq;
        })
      ),
      Stream.tapError(socketRetry(onRetry)),
      Stream.retry(
        Schedule.exponential("100 millis").pipe(
          Schedule.jittered,
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Math.min(5000, Duration.toMillis(duration)))
          ),
          Schedule.while(
            ({
              input,
              elapsed,
              duration,
            }: Schedule.Metadata<unknown, MailboxClientError>) =>
              input.error === "SocketDisconnected" &&
              elapsed + Duration.toMillis(duration) < 300_000
          )
        )
      )
    );
  });
