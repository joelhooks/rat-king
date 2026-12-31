import { createEventBus } from "@earendil-works/pi-coding-agent";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import type { Deliver } from "@rat-king/ratking-client/ratking";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Schema,
  Scope,
} from "effect";
import { flow } from "effect/Function";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as fc from "fast-check";

import { WebSocketPort } from "../../mailbox-client/src/watch.ts";
import { fakeMailbox } from "./fake-mailbox.ts";
import type { harness } from "./harness.ts";
import { within } from "./watched-clock.ts";

const PAGE = 100;

type TestResponse =
  | { readonly error: string }
  | { readonly released: boolean }
  | {
      readonly lease: Omit<Acquire.InputValue, "expiresAt"> & {
        readonly expiresAt: string;
        readonly generation: number;
        readonly leaseId: string;
      };
    }
  | { readonly receipt: Partial<Defs.ReceiptValue> };

const fenceBlocked = (
  active: boolean,
  input: Acquire.InputValue,
  generation: number
) =>
  active &&
  (input.generation !== generation || input.leaseId !== "3mxcx45mn7sex");

const pageOf = (
  events: readonly Defs.MessageEventValue[],
  params: URLSearchParams,
  most: number
) => {
  const [after = 0, throughSeq = events.length] = (
    params.get("cursor") ??
    params.get("afterSeq") ??
    "0"
  )
    .split(":")
    .map(Number);

  const waiting = events.filter(({ seq }) => seq > after && seq <= throughSeq);
  const limit = Math.min(most, Number(params.get("limit") ?? PAGE));
  const page = { events: waiting.slice(0, limit), throughSeq };

  if (waiting.length > limit) {
    Object.assign(page, {
      cursor: `${page.events.at(-1)?.seq}:${throughSeq}`,
    });
  }

  return page;
};

const lookup = (
  events: readonly Defs.MessageEventValue[],
  params: URLSearchParams
) => {
  const id = params.get("id");

  return Schema.decodeUnknownEffect(Schema.toType(Page.Output))({
    events: [],
    latestSeq: events.length,
    ...(id === null ? undefined : { matchedId: id }),
    messages: events.flatMap(({ envelope, receipt, seq }) =>
      id === null || envelope.aad.messageId === id
        ? [{ admissionSeq: seq, envelope, receipt }]
        : []
    ),
  }).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Page.Output))),
    Effect.map(
      (json) =>
        new Response(json, { headers: { "content-type": "application/json" } })
    ),
    Effect.orDie
  );
};

const PING = '{"$type":"sh.mschf.ratking.mailbox.subscribe#ping"}';

const say = (
  target: EventTarget,
  frame: {
    readonly $type: string;
    readonly answersPing?: boolean;
    readonly seq: number;
  }
) => {
  target.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify(frame) })
  );
};

const hangUp = (target: EventTarget, code: number) => {
  target.dispatchEvent(Object.assign(new Event("close"), { code }));
};

export const successorMailbox = (most = PAGE) => {
  const mailbox = fakeMailbox("accept");
  const sockets: EventTarget[] = [];
  const dead = new WeakSet<EventTarget>();
  const late: (() => void)[] = [];

  const line = {
    answersPing: false,
    leaseMoved: false,
    pings: 0,
    pongsLate: false,
    refusesPing: false,
  };

  const events: Defs.MessageEventValue[] = [];
  const attempts: Acquire.InputValue[] = [];
  let lease: Acquire.InputValue | undefined;
  let generation = 0;
  let until = 0;
  let failingReleases = 0;
  let maximum = 0;
  const leases = new Set<string>();
  const log: string[] = [];

  const notify = () => {
    for (const target of sockets) {
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ seq: events.length }),
        })
      );
    }
  };

  const http = HttpClient.make((request) =>
    Effect.gen(function* serve() {
      const url = new URL(request.url);
      const nsid = url.pathname;
      const now = yield* Clock.currentTimeMillis;

      const body = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "{}";

      const response = (value: TestResponse, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(value, { status }));

      if (nsid.endsWith(".acquireLease")) {
        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Acquire.Input)
        )(body).pipe(Effect.orDie);

        attempts.push(input);

        const active = lease !== undefined && until > now;

        if (fenceBlocked(active, input, generation)) {
          return response({ error: "LeaseHeld" }, 409);
        }

        if (!active) {
          leases.clear();
        }

        if (!active || input.harness.sessionId !== lease?.harness.sessionId) {
          generation += 1;
        }

        lease = input;
        until = now + 300_000;

        const session = Schema.decodeUnknownOption(Schema.String)(
          input.harness.sessionId
        ).pipe(Option.getOrElse(() => "unknown"));

        leases.add(session);
        maximum = Math.max(maximum, leases.size);
        log.push(`acquire:${session}`);

        return response({
          lease: {
            ...input,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(until)),
            generation,
            leaseId: "3mxcx45mn7sex",
          },
        });
      }

      if (nsid.endsWith(".resolveLease")) {
        return lease !== undefined && until > now
          ? response({
              lease: {
                ...lease,
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(until)),
                generation,
                leaseId: "3mxcx45mn7sex",
              },
            })
          : response({ error: "LeaseNotFound" }, 404);
      }

      if (nsid.endsWith(".releaseLease")) {
        if (failingReleases > 0) {
          failingReleases -= 1;

          return response({ error: "MailboxUnavailable" }, 503);
        }

        leases.clear();
        until = 0;
        log.push("release");

        return response({ released: true });
      }

      if (nsid.endsWith(".listPage")) {
        return HttpClientResponse.fromWeb(
          request,
          yield* lookup(events, url.searchParams)
        );
      }

      if (nsid.endsWith(".list")) {
        const page = pageOf(events, url.searchParams, most);

        const json = yield* Schema.encodeEffect(
          Schema.fromJsonString(List.Output)
        )({
          ...page,
          events: page.events.map((event) => ({
            ...event,
            $type: "sh.mschf.ratking.defs#messageEvent" as const,
          })),
        }).pipe(Effect.orDie);

        return HttpClientResponse.fromWeb(
          request,
          new Response(json, {
            headers: { "content-type": "application/json" },
          })
        );
      }

      if (nsid.endsWith(".deliver") || nsid.endsWith(".ack")) {
        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ message: Defs.MessageRef }))
        )(body).pipe(Effect.orDie);

        const event = events.find(
          (item) =>
            item.receipt.message.messageId === input.message.messageId &&
            item.receipt.message.senderDid === input.message.senderDid
        );

        return response({
          receipt: {
            ...event?.receipt,
            state: nsid.endsWith(".ack") ? "acked" : "delivered",
          },
        });
      }

      return yield* mailbox.http.execute(request);
    })
  );

  const hear = (target: EventTarget, frame: string | Uint8Array) => {
    if (frame === PING) {
      line.pings += 1;

      if (dead.has(target)) {
        return;
      }

      if (!line.answersPing || line.refusesPing || line.leaseMoved) {
        sockets.splice(sockets.indexOf(target), 1);
        hangUp(target, line.leaseMoved ? 4409 : 4401);

        return;
      }

      const answer = () => {
        say(target, {
          $type: "sh.mschf.ratking.mailbox.subscribe#pong",
          seq: events.length,
        });
      };

      if (line.pongsLate) {
        late.push(answer);
      } else {
        answer();
      }
    } else if (line.answersPing) {
      say(target, {
        $type: "sh.mschf.ratking.mailbox.subscribe#notice",
        answersPing: true,
        seq: events.length,
      });
    } else {
      notify();
    }
  };

  const socket = Layer.succeed(WebSocketPort, {
    connect: () => {
      const target = new EventTarget();
      sockets.push(target);

      return {
        addEventListener: target.addEventListener.bind(target),
        close: () => {
          const index = sockets.indexOf(target);

          if (index !== -1) {
            sockets.splice(index, 1);
          }
        },
        readyState: 1,
        removeEventListener: target.removeEventListener.bind(target),
        send: (frame) => {
          hear(target, frame);
        },
      };
    },
  });

  return {
    attempts,
    connected: () => sockets.length,
    cut: () => {
      for (const target of sockets.splice(0)) {
        dead.add(target);
      }
    },
    events,
    expire: () => {
      until = 0;
      leases.clear();
    },
    failRelease: (times = Number.POSITIVE_INFINITY) => {
      failingReleases = times;
    },
    forget: () => {
      sockets.length = 0;
    },
    http,
    latePongs: () => {
      for (const answer of late.splice(0)) {
        answer();
      }
    },
    line,
    log,
    maximum: () => maximum,
    notify,
    requests: mailbox.requests,
    socket,
  };
};

const Place = Schema.fromJsonString(Schema.Struct({ afterSeq: Schema.Int }));

export const savedPlace = Effect.fn("Test.savedPlace")(function* savedPlace(
  state: string,
  seq: number
) {
  const fs = yield* FileSystem.FileSystem;

  yield* within(
    `the reader to save its place at ${seq}`,
    fs.readFileString(`${state}/cursors/tester.json`).pipe(
      Effect.flatMap(Schema.decodeEffect(Place)),
      Effect.map(({ afterSeq }) => afterSeq >= seq),
      Effect.orElseSucceed(() => false),
      Effect.tap(() => Effect.sleep("5 millis")),
      Effect.repeat({ until: (saved) => saved })
    )
  );
});

export const startReader = (
  layer: ReturnType<typeof harness>,
  facts: SessionFacts,
  onInboxDrained?: (drained: boolean) => void
) =>
  Effect.gen(function* bootReader() {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(layer, scope);
    const king = yield* RatKing.pipe(Effect.provideContext(context));
    const live = yield* Deferred.make<boolean>();
    const held = yield* Deferred.make<boolean>();

    const deliveries = yield* Queue.unbounded<{
      readonly inbound: Parameters<Deliver>[0];
      readonly ack: Effect.Effect<void>;
    }>();

    const run = king.run(
      {
        ...facts,
        onState: (state) => {
          facts.onState?.(state);

          if (ReaderState.$is("Live")(state)) {
            Deferred.doneUnsafe(live, Exit.succeed(true));
          }

          if (ReaderState.$is("SendOnly")(state)) {
            Deferred.doneUnsafe(held, Exit.succeed(true));
          }
        },
      },
      (inbound, _settled, ack) =>
        Queue.offer(deliveries, { ack: ack ?? Effect.void, inbound }).pipe(
          Effect.asVoid
        ),
      onInboxDrained
    );

    yield* run.pipe(
      Effect.provideContext(Context.add(context, Scope.Scope, scope))
    );

    return {
      context,
      deliveries,
      held: Deferred.await(held),
      king,
      live: Deferred.await(live),
      stop: Scope.close(scope, Exit.void),
    };
  });

export const runModel = <M extends object, S, E, R>(
  steps: readonly S[],
  model: M,
  action: (model: M, step: S) => Effect.Effect<void, E, R>
) =>
  Effect.gen(function* executeModel() {
    const context = yield* Effect.context<R>();

    const commands = steps.map((step): fc.AsyncCommand<M, object> => ({
      check: () => true,
      run: flow(
        (state: M) => action(state, step),
        Effect.runPromiseWith(context)
      ),
      toString: () => JSON.stringify(step),
    }));

    yield* Effect.promise(
      fc.asyncModelRun.bind(
        null,
        () => ({ model, real: createEventBus() }),
        commands
      )
    );
  });
