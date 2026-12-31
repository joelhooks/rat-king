import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as Confirm from "@rat-king/lexicon/mailbox.confirmListing";
import * as Waiting from "@rat-king/lexicon/mailbox.listWaiting";
import * as State from "@rat-king/lexicon/mailbox.waitingState";
import { ownIdentity, prepare } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { ratkingExtension } from "../../../packages/pi-ratking/src/extension.ts";
import type { SessionStart } from "../../../packages/pi-ratking/src/extension.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import {
  savedPlace,
  startReader,
} from "../../../packages/pi-ratking/test/successor-fixture.ts";
import type { WaitingList } from "../../../packages/ratking-client/src/waiting-list.ts";
import { transitionMessage } from "../../mailbox/src/mailbox.ts";
import { redeliver } from "../../mailbox/src/redelivery.ts";
import { MailboxStore } from "../../mailbox/src/store.ts";
import {
  confirmListing,
  listWaiting,
  waitingState,
} from "../../mailbox/src/waiting.ts";
import { testStoreFor } from "../../mailbox/test/helpers.ts";
import {
  ENDPOINT,
  SERVICE,
  fakeMailbox,
  mail,
  people,
  seeded,
  socketLayer,
} from "./fixture.ts";

const original = {
  $type: "sh.mschf.ratking.relay#message",
  body: "original words",
  cc: false,
  did: "did:web:other.agents.example.invalid",
  encrypted: false,
  from: "other",
  id: "3mxcx45mn7xyz",
  kind: "ask",
  label: null,
  replyTo: null,
  summary: null,
  verified: true,
};

const thread = "3mxcx45mn7abc";

const routed = { ...original, kind: "message", replyTo: thread, thread };

const records = {
  claim: {
    $type: "sh.mschf.ratking.thread#control",
    op: "claim",
    thread: "3mxcx45mn7abc",
  },
  handled: { $type: "sh.mschf.ratking.relay#handled", id: original.id },
  owner: {
    $type: "sh.mschf.ratking.thread#message",
    original: routed,
    router: "peer",
    thread,
  },
  project: original,
  router: routed,
};

const setup = Effect.fn("Test.readerList")(function* setup(
  count: number,
  kind:
    | "questions"
    | keyof typeof records
    | "newRetry"
    | "oldRetry"
    | "attention"
    | "phone"
    | "retry"
    | "mixed"
    | "unopened"
    | "front"
    | "copy" = "questions",
  relayMode: "copy" | "front" = "front"
) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const who = yield* people;
  const { did } = who.tester;
  const storage = yield* testStoreFor(did);
  const store = yield* MailboxStore.pipe(Effect.provide(storage.layer));

  const relay = kind === "front" || kind === "copy";
  const pair = relay || kind === "attention";

  const record = JSON.stringify(
    Object.entries(records).find(([name]) => name === kind)?.[1]
  );

  const rows = yield* Effect.forEach(
    Array.from({ length: count }, (_, i) => i + 1),
    (seq) =>
      mail(
        who,
        seq,
        kind === "retry" || kind === "oldRetry" || pair || record !== undefined
          ? "delivered"
          : "accepted",
        {
          body: "old question",
          ...(kind === "mixed"
            ? { cc: ["tester"], from: "unverified", to: "other" }
            : undefined),
          ...(kind === "phone"
            ? { kind: "message" as const, quiet: true as const }
            : { kind: "ask" as const }),
          summary: "answer this",
        },
        {
          record,
          sender: kind === "unopened" && seq > 1 ? "other" : "peer",
        }
      )
  );

  yield* store.transaction((tx) => {
    for (const { event } of rows) {
      const receipt = { ...event.receipt, wakeReason: "ask", woke: true };

      if (kind === "mixed" && event.seq === 1) {
        Object.assign(receipt, { delegatedTo: who.peer.did });
      }

      tx.append({
        ...event,
        $type: "sh.mschf.ratking.defs#messageEvent",
        receipt,
      });
      tx.put({
        admission: receipt,
        canonicalBytes: "fixture",
        current: receipt,
        envelope: event.envelope,
      });
    }
  });
  const events = [...rows];
  const fake = fakeMailbox(events);

  const forwards = ["attention", "owner", "project"].includes(kind);

  if (forwards) {
    Object.assign(fake.attention.prefs ?? {}, {
      forward: [kind === "attention" ? "other" : "joel-iphone"],
    });
  }

  const acked: string[] = [];

  const fault = {
    acquired: 0,
    attempts: 0,
    confirm: false,
    lookups: 0,
    query: false,
    reconnect: false,
    refuse: 0,
  };

  const rejected = yield* Deferred.make<boolean>();
  const confirms: Confirm.InputValue[] = [];
  const pages: Waiting.ParamsValue[] = [];

  const onAck = Effect.fn("Test.onAck")(function* onAck(
    pathname: string,
    status: number,
    body: string
  ) {
    if (kind !== "oldRetry" || !pathname.endsWith(".ack") || status !== 200) {
      return;
    }

    const ack = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Ack.Input)
    )(body);

    const now = yield* Clock.currentTimeMillis;
    yield* store.transaction((tx) => {
      const row = tx.get(ack.message.senderDid, ack.message.messageId);

      if (row !== undefined) {
        acked.push(transitionMessage(tx, row, "ack", now).state);
      }
    });
  });

  const http = HttpClient.make((request) =>
    Effect.gen(function* respond() {
      const url = new URL(request.url);

      const body = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "";

      if (
        url.pathname.endsWith(".getPeerDocument") &&
        url.searchParams.get("did") === who.other.did
      ) {
        fault.lookups += 1;
      }

      if (url.pathname.endsWith(".acquireLease") && fault.refuse !== 0) {
        const status = fault.refuse;
        fault.refuse = 0;

        const fresh = yield* mail(who, count + 1, "accepted", {
          body: "during acquisition",
          kind: "ask",
        });

        events.push(fresh);
        yield* store.transaction((tx) => {
          const { event } = fresh;
          tx.append({ ...event, $type: "sh.mschf.ratking.defs#messageEvent" });
          tx.put({
            admission: event.receipt,
            canonicalBytes: "new",
            current: event.receipt,
            envelope: event.envelope,
          });
        });
        yield* Deferred.succeed(rejected, true);

        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { error: status === 409 ? "LeaseHeld" : "MailboxUnavailable" },
            { status }
          )
        );
      }

      if (url.pathname.endsWith(".renewLease") && fault.reconnect) {
        fault.reconnect = false;

        if (kind === "newRetry") {
          const { event } = yield* mail(
            who,
            count + 1,
            "delivered",
            { body: "new urgent", kind: "ask" },
            { urgent: true }
          );

          yield* store.transaction((tx) => {
            tx.append({
              ...event,
              $type: "sh.mschf.ratking.defs#messageEvent",
            });
            tx.put({
              admission: event.receipt,
              canonicalBytes: "later",
              current: event.receipt,
              envelope: event.envelope,
            });
          });
        }

        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "LeaseMismatch" }, { status: 409 })
        );
      }

      if (url.pathname.endsWith(".listWaiting")) {
        const params = yield* Waiting.decodeParams([
          ...url.searchParams.entries(),
        ]);

        pages.push(params);

        if (fault.query) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "MailboxUnavailable" }, { status: 503 })
          );
        }

        const page = yield* listWaiting(params, did).pipe(
          Effect.provideService(MailboxStore, store),
          Effect.flatMap(Schema.encodeEffect(Waiting.Output))
        );

        return HttpClientResponse.fromWeb(request, Response.json(page));
      }

      if (url.pathname.endsWith(".confirmListing")) {
        const input = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Confirm.Input)
        )(body);

        fault.attempts += 1;

        if (fault.confirm) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "LeaseMismatch" }, { status: 409 })
          );
        }

        const result = yield* confirmListing(input, did).pipe(
          Effect.provideService(MailboxStore, store)
        );

        confirms.push(input);

        return HttpClientResponse.fromWeb(request, Response.json(result));
      }

      const response = yield* fake.http.execute(request);

      yield* onAck(url.pathname, response.status, body);

      if (url.pathname.endsWith(".acquireLease")) {
        const lease = fake.lease();

        if (lease !== undefined) {
          fault.acquired += 1;
          yield* store.transaction((tx) => {
            tx.setLease({
              expiresAt: Date.parse(lease.expiresAt),
              generation: lease.generation,
              leaseId: lease.leaseId,
            });
            const head = tx.watermark();
            redeliver(tx, Math.max(count, head) + 1);

            for (const event of tx.events(head, tx.watermark(), 100)) {
              if (Schema.is(Defs.MessageEvent)(event)) {
                events.push({ event, state: event.receipt.state });
              }
            }
          });

          if (pair && fault.acquired === 1) {
            events.push(
              yield* mail(
                who,
                count + 2,
                "accepted",
                { body: "new urgent", kind: "ask" },
                { urgent: true }
              )
            );
          }

          if (fault.reconnect) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                lease: {
                  ...lease,
                  expiresAt: DateTime.formatIso(
                    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 3000)
                  ),
                },
              })
            );
          }
        }
      }

      return response;
    }).pipe(
      Effect.catchTag("XrpcFailure", (failure) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(failure.response, { status: failure.status })
          )
        )
      ),
      Effect.orDie
    )
  );

  const phone = ["phone", "front", "copy", "newRetry", "oldRetry"].includes(
    kind
  )
    ? [
        {
          fallbackMinutes: 10,
          mode: kind === "copy" ? ("copy" as const) : relayMode,
          name: "tester",
          to: "joel-iphone",
        },
      ]
    : [];

  const owners = kind === "owner" ? [{ name: "peer", owners: ["tester"] }] : [];

  const layer = harness(state, http, [], {
    attentionLevers: forwards,
    relays:
      kind === "handled" || kind === "project" || kind === "router"
        ? [
            {
              fallbackMinutes: 10,
              mode: "front",
              name: kind === "handled" ? "tester" : "peer",
              to: kind === "handled" ? "peer" : "tester",
            },
          ]
        : phone,
    secrets: seeded(who),
    threadRouting:
      kind === "claim" || kind === "router"
        ? [{ name: "tester", owners: ["peer"] }]
        : owners,
  }).pipe(Layer.provideMerge(socketLayer));

  yield* Directory.use((directory) =>
    directory.record("peer", who.peerDocument)
  ).pipe(Effect.provide(layer));

  if (kind === "attention") {
    yield* Directory.use((directory) =>
      directory.record("other", who.otherDocument)
    ).pipe(Effect.provide(layer));
  }

  const shown: WaitingList[] = [];
  const bodies: string[] = [];

  const start = Effect.fn("Test.restart")(function* start(
    session: string,
    mode:
      | "normal"
      | "interrupt"
      | "keepsPlace"
      | "noHost"
      | "lost"
      | "restart" = "normal",
    expected = 0
  ) {
    const offered = yield* Deferred.make<boolean>();
    const drained = yield* Deferred.make<boolean>();

    const facts = {
      alive: () => false,
      env: Option.some("tester"),
      pane: Option.none(),
      pid: 1,
      session,
    };

    if (mode !== "noHost") {
      Object.assign(facts, {
        showWaiting: (list: WaitingList) =>
          mode === "interrupt"
            ? Deferred.succeed(offered, true).pipe(Effect.andThen(Effect.never))
            : Effect.sync(() => {
                shown.push(list);

                return true;
              }),
      });
    }

    const reader = yield* startReader(layer, facts, (done) => {
      if (done && (mode !== "lost" || fault.acquired >= 2)) {
        Deferred.doneUnsafe(drained, Exit.succeed(true));
      }
    });

    if (mode === "restart") {
      yield* Deferred.await(rejected);
      yield* reader.stop;

      return;
    }

    if (kind === "newRetry") {
      yield* Effect.sync(() => fake.sends.length > 0).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("10 millis"),
          until: (done) => done,
        }),
        Effect.timeout("10 seconds")
      );
    } else if (pair) {
      yield* Effect.sync(
        () =>
          fake.calls.filter((call) => call.nsid.endsWith(".deliver")).length >=
            2 && fake.sends.length >= (session === "saved" ? 2 : 1)
      ).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("10 millis"),
          until: (done) => done,
        }),
        Effect.timeout("5 seconds")
      );

      for (const { inbound } of yield* Queue.clear(reader.deliveries)) {
        if ("body" in inbound) {
          bodies.push(inbound.body);
        }
      }
    } else if (expected === 0) {
      yield* Deferred.await(mode === "interrupt" ? offered : drained).pipe(
        Effect.timeout("10 seconds")
      );
    } else {
      const { inbound } = yield* Queue.take(reader.deliveries).pipe(
        Effect.timeout("15 seconds")
      );

      if ("body" in inbound) {
        bodies.push(inbound.body);
      }

      if (mode === "keepsPlace") {
        yield* savedPlace(state, events.at(-1)?.event.seq ?? 0);
      }
    }

    if (mode !== "interrupt" && shown.length > fault.attempts) {
      yield* Effect.sync(() => fault.attempts === shown.length).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("5 millis"),
          until: (done) => done,
        }),
        Effect.timeout("2 seconds")
      );
    }

    expect(yield* Queue.size(reader.deliveries)).toBe(0);
    yield* reader.stop;
  });

  const status = (index: number) =>
    Schema.decodeUnknownEffect(State.Params)({
      ...rows[index]?.event.receipt.message,
      recipientDid: did,
    }).pipe(
      Effect.flatMap((ref) => waitingState(ref, did, [did])),
      Effect.provideService(MailboxStore, store),
      Effect.map((value) => value.state)
    );

  return {
    acked,
    bodies,
    confirms,
    events,
    fake,
    fault,
    layer,
    pages,
    rows,
    shown,
    start,
    state,
    status,
    storage,
    store,
    who,
  };
});

it.live(
  "Pi offers the list, stays live while busy and confirms a display after ten seconds",
  () =>
    Effect.gen(function* extension() {
      const box = yield* setup(1);
      const offered = yield* Deferred.make<WaitingList>();
      const visible = yield* Deferred.make<boolean>();
      const live = yield* Deferred.make<boolean>();

      const handlers = {
        end: Option.none<() => Promise<void>>(),
        start: Option.none<(start: SessionStart) => Promise<void>>(),
      };

      const install = ratkingExtension({
        facts: (session) =>
          Effect.succeed({
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session,
          }),
        layer: box.layer,
        tool: Effect.succeed("ratking"),
      });

      yield* Effect.promise(
        install.bind(undefined, {
          events: { emit: () => {}, on: () => () => {} },
          onSessionEnd: (handler) => {
            handlers.end = Option.some(handler);
          },
          onSessionStart: (handler) => {
            handlers.start = Option.some(handler);
          },
          registerMessageRenderer: () => {},
          registerTool: () => {},
          sendMessage: () => {},
          showWaiting: (list) =>
            Deferred.succeed(offered, list).pipe(
              Effect.andThen(Deferred.await(visible))
            ),
        })
      );
      const start = yield* Effect.fromOption(handlers.start);
      const end = yield* Effect.fromOption(handlers.end);
      yield* Effect.addFinalizer(() => Effect.promise(end));
      yield* Effect.promise(
        start.bind(undefined, {
          onReaderState: (reader) => {
            if (Predicate.isTagged(reader, "Live")) {
              Deferred.doneUnsafe(live, Exit.succeed(true));
            }
          },
          session: "busy",
          warn: () => {},
        })
      );

      const list = yield* Deferred.await(offered).pipe(
        Effect.timeout("4 seconds")
      );

      expect(list.messages[0]?.id).toBe(
        box.rows[0]?.event.receipt.message.messageId
      );
      yield* Deferred.await(live).pipe(Effect.timeout("3 seconds"));
      yield* Effect.sleep("10100 millis");
      expect(yield* box.status(0)).toBe("waiting");
      yield* Deferred.succeed(visible, true);
      yield* box.status(0).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("10 millis"),
          until: (value) => value === "listed",
        }),
        Effect.timeout("2 seconds")
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each([true, false])(
  "a list not seen under the original lease remains waiting, lease lost: %s",
  (lost) =>
    Effect.gen(function* invisible() {
      const box = yield* setup(1);
      box.fault.reconnect = lost;
      const offered = yield* Deferred.make<boolean>();
      const visible = yield* Deferred.make<boolean>();
      const ready = yield* Deferred.make<boolean>();

      const reader = yield* startReader(
        box.layer,
        {
          alive: () => false,
          env: Option.some("tester"),
          pane: Option.none(),
          pid: 1,
          session: "busy",
          showWaiting: () =>
            Deferred.succeed(offered, true).pipe(
              Effect.andThen(Deferred.await(visible))
            ),
        },
        (done) => {
          if (done && box.fault.acquired >= (lost ? 2 : 1)) {
            Deferred.doneUnsafe(ready, Exit.succeed(true));
          }
        }
      );

      yield* Deferred.await(offered).pipe(Effect.timeout("5 seconds"));
      yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"));
      yield* Deferred.succeed(visible, lost);
      yield* Effect.sleep("200 millis");
      expect(box.fault.attempts).toBe(0);
      expect(yield* box.status(0)).toBe("waiting");
      yield* reader.stop;
      yield* box.start("next");
      expect(yield* box.status(0)).toBe("listed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

const journalCase = Effect.fn("Test.journalCase")(function* journalCase(
  mode: string,
  due: number
) {
  const box = yield* setup(1, "oldRetry", mode === "copy" ? "copy" : "front");
  const fs = yield* FileSystem.FileSystem;
  const ref = box.rows[0]?.event.receipt.message;
  const pending = mode === "injected" ? "injected" : "pending";
  yield* fs.makeDirectory(`${box.state}/relay`, { recursive: true });
  yield* fs.writeFileString(
    `${box.state}/relay/tester.json`,
    JSON.stringify([
      {
        due,
        forwarded: mode === "early" ? undefined : mode !== "pending",
        record: {
          ...original,
          body: "old question",
          did: mode === "other" ? box.who.other.did : ref?.senderDid,
          from: "peer",
          id: ref?.messageId,
        },
        settled: false,
        state: ["handled", "early", "other", "copy"].includes(mode)
          ? "handled"
          : pending,
      },
    ])
  );

  return box;
});

it.live.each(["overdue", "later"] as const)(
  "a pending relay currently displays both the staff fallback and the old retry: %s",
  (when) =>
    Effect.gen(function* duplicate() {
      const real = yield* Clock.Clock;
      let now = yield* Clock.currentTimeMillis;
      const due = when === "overdue" ? now - 1 : now + 1000;
      const box = yield* journalCase("sent", due);
      const ref = box.rows[0]?.event.receipt.message;

      const clock: Clock.Clock = {
        currentTimeMillis: Effect.sync(() => now),
        currentTimeMillisUnsafe: () => now,
        currentTimeNanos: real.currentTimeNanos,
        currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
        monotonicTimeNanos: real.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
        sleep: (duration) => real.sleep(duration),
      };

      const layer = Layer.merge(box.layer, Layer.succeed(Clock.Clock, clock));

      const reader = yield* startReader(layer, {
        alive: () => false,
        env: Option.some("tester"),
        pane: Option.none(),
        pid: 1,
        session: "fallback",
        showWaiting: () => Effect.succeed(true),
      });

      const first = yield* Queue.take(reader.deliveries).pipe(
        Effect.timeout("6 seconds")
      );

      now = Math.max(now, due);

      const second = yield* Queue.take(reader.deliveries).pipe(
        Effect.timeout("6 seconds")
      );

      const fallback = "[staff did not handle]\nold question";

      const retry =
        "Not forwarded: this retry predates startup and went out before.\nold question";

      expect([first.inbound, second.inbound]).toMatchObject(
        (when === "overdue" ? [fallback, retry] : [retry, fallback]).map(
          (body) => ({ body, did: ref?.senderDid, id: ref?.messageId })
        )
      );
      expect(box.acked).toEqual([]);
      expect(
        box.fake.calls.filter(({ nsid }) => nsid.endsWith(".ack"))
      ).toEqual([]);
      expect(box.fake.sends).toEqual([]);
      yield* reader.stop;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each([
  "handled",
  "early",
  "sent",
  "pending",
  "other",
  "copy",
  "injected",
] as const)(
  "old relay retry respects journal evidence: %s",
  (mode) =>
    Effect.gen(function* journal() {
      const box = yield* journalCase(
        mode,
        (yield* Clock.currentTimeMillis) + 600_000
      );

      const handled = mode === "handled" || mode === "early";
      yield* box.start("journal", "normal", handled ? 0 : 1);
      expect(box.fake.sends).toHaveLength(0);

      if (handled) {
        expect(box.acked).toEqual(["acked"]);
        expect(box.bodies).toEqual([]);

        return;
      }

      expect(box.acked).toEqual([]);
      expect(box.bodies[0]).toContain("old question");
      expect(box.bodies[0]).toContain(
        ["sent", "injected"].includes(mode)
          ? "went out before"
          : "may have gone out before"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each(["router", "owner"] as const)(
  "old mail keeps the forwarding handoff local: %s",
  (kind) =>
    Effect.gen(function* local() {
      const box = yield* setup(1, kind);
      const fs = yield* FileSystem.FileSystem;

      if (kind === "router") {
        yield* fs.makeDirectory(`${box.state}/thread-routing`, {
          recursive: true,
        });
        yield* fs.writeFileString(
          `${box.state}/thread-routing/tester.json`,
          JSON.stringify([
            {
              owners: [{ did: box.who.peer.did, name: "peer" }],
              state: "owned",
              thread,
            },
          ])
        );
      }

      yield* box.start("local", "normal", 1);
      expect(box.bodies[0]).toContain("original words");
      expect(box.bodies[0]).toContain("Not forwarded");
      expect(box.fake.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each(["claim", "handled", "project"] as const)(
  "redelivered records retain their effect: %s",
  (kind) =>
    Effect.gen(function* controls() {
      const box = yield* setup(1, kind);
      const fs = yield* FileSystem.FileSystem;

      if (kind === "handled") {
        yield* fs.makeDirectory(`${box.state}/relay`, { recursive: true });
        yield* fs.writeFileString(
          `${box.state}/relay/tester.json`,
          JSON.stringify([
            {
              due: (yield* Clock.currentTimeMillis) + 600_000,
              forwarded: true,
              record: original,
              settled: false,
              state: "pending",
            },
          ])
        );
      }

      yield* box.start("record", "normal", kind === "project" ? 1 : 0);

      if (kind === "project") {
        expect(box.bodies[0]).toContain("original words");
        expect(box.bodies[0]).toContain("Not forwarded");
      } else {
        expect(
          box.fake.calls.filter((call) => call.nsid.endsWith(".ack"))
        ).toHaveLength(1);
        const dir = kind === "claim" ? "thread-routing" : "relay";
        expect(
          yield* fs.readFileString(`${box.state}/${dir}/tester.json`)
        ).toContain(kind === "claim" ? "owned" : "handled");
      }

      expect(box.fake.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a new urgent letter retried after lease loss still goes out",
  () =>
    Effect.gen(function* newer() {
      const box = yield* setup(1, "newRetry");
      box.fault.reconnect = true;
      yield* box.start("new", "lost");
      expect(box.fault.acquired).toBeGreaterThan(1);
      expect(
        box.fake.sends
          .map((send) => new TextDecoder().decode(send.ciphertext))
          .join("")
      ).toContain("new urgent");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "an old retry stays local across three starts until no longer pending",
  () =>
    Effect.gen(function* retries() {
      const box = yield* setup(1, "oldRetry");

      for (const session of ["one", "two", "three"]) {
        yield* box.start(session, "keepsPlace", 1);
        expect(box.bodies.at(-1)).toContain("Not forwarded");
        expect(box.fake.sends).toHaveLength(0);
      }

      box.storage.sql.exec("DELETE FROM messages");
      yield* box.start("empty");
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(`${box.state}/earlier/tester.json`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a reader that stopped before it saved its place gets the letter again and calls the inbox empty once it is acknowledged",
  () =>
    Effect.gen(function* lostPlace() {
      const box = yield* setup(1, "oldRetry");
      const fs = yield* FileSystem.FileSystem;
      const place = `${box.state}/cursors/tester.json`;

      yield* box.start("one", "keepsPlace", 1);

      const seq = box.events.at(-1)?.event.seq ?? 0;

      yield* fs.writeFileString(place, JSON.stringify({ afterSeq: seq - 1 }));

      const drained: boolean[] = [];
      const empty = yield* Deferred.make<boolean>();

      const reader = yield* startReader(
        box.layer,
        {
          alive: () => false,
          env: Option.some("tester"),
          pane: Option.none(),
          pid: 1,
          session: "two",
          showWaiting: () => Effect.succeed(true),
        },
        (done) => {
          drained.push(done);

          if (done) {
            Deferred.doneUnsafe(empty, Exit.succeed(true));
          }
        }
      );

      const { ack, inbound } = yield* Queue.take(reader.deliveries).pipe(
        Effect.timeout("15 seconds")
      );

      expect("body" in inbound && inbound.body).toContain("Not forwarded");
      yield* savedPlace(box.state, seq);
      expect(drained).not.toContain(true);
      yield* ack;
      yield* Deferred.await(empty).pipe(Effect.timeout("10 seconds"));
      yield* reader.stop;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

const openCopies = Effect.fn("Test.openCopies")(function* openCopies({
  who,
  fake,
}: Effect.Success<ReturnType<typeof setup>>) {
  const recipient = yield* prepare({
    endpoint: ENDPOINT,
    own: yield* ownIdentity(who.other),
    peers: [who.testerDocument],
    serviceDid: SERVICE,
  }).pipe(Effect.provideService(HttpClient.HttpClient, fake.http));

  const bodies: string[] = [];

  for (const send of fake.sends) {
    bodies.push((yield* recipient.open(send)).body);
  }

  return bodies.join("\n");
});

it.live.each(["front", "copy", "attention"] as const)(
  "only the old retry stays local before new urgent mail via %s",
  (kind) =>
    Effect.gen(function* routing() {
      for (const session of ["saved", "fresh"]) {
        const box = yield* setup(1, kind);

        if (session === "saved") {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${box.state}/cursors`, { recursive: true });
          yield* fs.writeFileString(
            `${box.state}/cursors/tester.json`,
            JSON.stringify({ afterSeq: 1 })
          );
        }

        yield* box.start(session);
        expect(box.fake.sends).toHaveLength(session === "saved" ? 2 : 1);

        const forwarded =
          kind === "attention"
            ? yield* openCopies(box)
            : box.fake.sends
                .map((send) => new TextDecoder().decode(send.ciphertext))
                .join("\n");

        expect(forwarded).toContain("new urgent");
        expect(forwarded.includes("old question")).toBe(session === "saved");
        expect(
          box.bodies.some(
            (body) =>
              body.includes("Not forwarded") && body.includes("old question")
          )
        ).toBe(session === "fresh");
        expect(box.bodies.some((body) => body.includes("new urgent"))).toBe(
          kind !== "front"
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each([409, 503, 0])(
  "mail arriving during a failed lease attempt stays on the full path: %i",
  (status) =>
    Effect.gen(function* between() {
      const box = yield* setup(2);
      box.fault.refuse = status || 503;

      if (status === 0) {
        yield* box.start("cut", "restart");
      }

      yield* box.start("win", "normal", 1);
      expect(box.bodies).toEqual(["during acquisition"]);
      expect(box.shown[0]?.messages.map(({ id }) => id)).toEqual(
        box.rows
          .toReversed()
          .map(({ event }) => event.receipt.message.messageId)
      );
      expect(box.confirms[0]?.throughSeq).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a lost lease does not show a second list in the same session",
  () =>
    Effect.gen(function* reacquire() {
      const box = yield* setup(2);
      box.fault.reconnect = true;
      yield* box.start("one", "lost");
      expect(box.fault.acquired).toBeGreaterThan(1);
      expect(box.shown).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "refused confirmation cannot silence the next question",
  () =>
    Effect.gen(function* refused() {
      const box = yield* setup(1);
      box.fault.confirm = true;
      yield* box.start("one");
      expect(yield* box.status(0)).toBe("waiting");
      box.fault.confirm = false;
      yield* box.start("two");
      expect(box.shown.map((list) => list.triggerTurn)).toEqual([true, true]);
      expect(yield* box.status(0)).toBe("listed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "unopened letters count but do not bury an older question",
  () =>
    Effect.gen(function* unopened() {
      const box = yield* setup(8, "unopened");
      yield* box.start("one");
      expect(box.shown[0]?.content).toContain("8 waiting");
      expect(box.shown[0]?.content).toContain("Could not open 7");
      expect(box.fault.lookups).toBe(1);
      expect(box.shown[0]?.messages).toHaveLength(1);
      expect(box.confirms[0]?.exceptions).toHaveLength(7);
      expect(yield* box.status(0)).toBe("listed");
      expect(yield* box.status(1)).toBe("waiting");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live("a confirmed question stays visible without another turn", () =>
  Effect.gen(function* quiet() {
    const box = yield* setup(1);
    yield* box.start("one");
    yield* box.start("two");
    expect(box.shown.map((list) => list.triggerTurn)).toEqual([true, false]);
    expect(box.shown[1]?.messages).toEqual(box.shown[0]?.messages);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live.each([121, 241])(
  "unseen questions come first without dropping unanswered questions from %i waiting",
  (count) =>
    Effect.gen(function* rotation() {
      const box = yield* setup(count);

      const ids = box.rows
        .toReversed()
        .map(({ event }) => event.receipt.message.messageId);

      const seen = new Set<string>();

      for (let offset = 0; offset < count; offset += 120) {
        yield* box.start(String(offset));
        const list = box.shown.at(-1);
        const printed = list?.messages.map(({ id }) => id);
        expect(printed).toEqual(
          [...ids.slice(offset), ...ids.slice(0, offset)].slice(0, 120)
        );
        expect(list?.content).toContain(`Earlier mail: ${count} waiting`);
        expect(list?.content).toContain(
          count === 121
            ? "1 more question. Run ratking inbox"
            : "121 more questions. Run ratking inbox"
        );

        for (const id of printed ?? []) {
          expect(list?.content).toContain(id);
          seen.add(id);
        }

        expect(box.confirms.at(-1)?.exceptions).toHaveLength(count - seen.size);
        expect(yield* box.status(count - 1)).toBe("listed");
      }

      expect(seen).toEqual(new Set(ids));
      expect(yield* box.status(0)).toBe("listed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each([101, 121])(
  "the reader confirms only named questions on two starts with %i waiting",
  (count) =>
    Effect.gen(function* twice() {
      const box = yield* setup(count);

      const ids = box.rows
        .toReversed()
        .slice(0, 120)
        .map((row) => row.event.receipt.message.messageId);

      const before = yield* box.store.readTransaction((tx) =>
        tx.events(0, count, count)
      );

      for (const session of ["first", "second"]) {
        yield* box.start(session);
        const rotated = count === 121 && session === "second";
        expect(box.shown.at(-1)?.messages.map((message) => message.id)).toEqual(
          rotated
            ? [
                box.rows[0]?.event.receipt.message.messageId,
                ...ids.slice(0, 119),
              ]
            : ids
        );

        if (count === 121) {
          expect(box.shown.at(-1)?.content).toContain(
            "1 more question. Run ratking inbox"
          );
        }

        expect(box.shown.at(-1)?.triggerTurn).toBe(true);
        expect(box.confirms.at(-1)?.exceptions).toEqual(
          count === 121 ? [rotated ? 2 : 1] : []
        );
        expect(
          box.pages.every(
            (page) =>
              page.generation === 1 &&
              page.leaseId !== undefined &&
              page.throughSeq === count
          )
        ).toBe(true);
        expect(
          yield* box.store.readTransaction((tx) => tx.events(0, count, count))
        ).toEqual(before);

        expect(yield* box.status(count - 1)).toBe("listed");
        expect(yield* box.status(0)).toBe(
          count === 121 && !rotated ? "waiting" : "listed"
        );

        if (rotated) {
          expect(yield* box.status(1)).toBe("waiting");
        }

        if (session === "first") {
          box.storage.sql.exec(
            "DELETE FROM metadata WHERE key='waitingListing'"
          );
          expect(yield* box.status(count - 1)).toBe("waiting");
        }
      }

      expect(box.shown).toHaveLength(2);
      expect(box.confirms).toHaveLength(2);
      expect(box.fake.sends).toEqual([]);
      expect(
        box.fake.calls.filter((call) =>
          /\.(?:deliver|ack|markRead)$/u.test(call.nsid)
        )
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a start interrupted before display retries without confirming or acknowledging",
  () =>
    Effect.gen(function* cutoff() {
      const box = yield* setup(3);
      yield* box.start("cut", "interrupt");
      expect(box.confirms).toHaveLength(0);
      expect(yield* box.status(0)).toBe("waiting");
      yield* box.start("again");
      expect(box.shown[0]?.messages).toHaveLength(3);
      expect(yield* box.status(0)).toBe("listed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "copies stay quiet, claimed names need verification and delegated letters stay out",
  () =>
    Effect.gen(function* mixed() {
      const box = yield* setup(2, "mixed");
      yield* box.start("mixed");
      expect(box.shown[0]?.messages.map(({ id }) => id)).toEqual([
        box.rows[1]?.event.receipt.message.messageId,
      ]);
      expect(box.shown[0]?.triggerTurn).toBe(false);
      expect(box.shown[0]?.content).toContain(box.who.peer.did);
      expect(box.shown[0]?.content).not.toContain("unverified");
      expect(yield* box.status(0)).toBe("waiting");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live.each(["recipient", "future", "broken", "missing"] as const)(
  "a saved position does not use unrelated recovery evidence: %s",
  (mode) =>
    Effect.gen(function* stale() {
      const box = yield* setup(2);
      yield* box.start("one");
      const fs = yield* FileSystem.FileSystem;
      const file = `${box.state}/earlier/tester.json`;

      if (mode === "missing") {
        yield* fs.remove(file);
      } else {
        const json = JSON.stringify({
          members: null,
          recipient:
            mode === "recipient" ? box.who.peer.did : box.who.tester.did,
          through: mode === "future" ? 3 : 2,
        });

        yield* fs.writeFileString(file, mode === "broken" ? "{" : json);
      }

      yield* box.start("two");
      expect(box.pages).toHaveLength(1);
      expect(box.shown).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live.each(["noHost", "cursor", "zero"] as const)(
  "no list for an existing reader or a host without display evidence: %s",
  (mode) =>
    Effect.gen(function* unchanged() {
      const box = yield* setup(3);

      if (mode !== "noHost") {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${box.state}/cursors`, { recursive: true });
        yield* fs.writeFileString(
          `${box.state}/cursors/tester.json`,
          JSON.stringify({ afterSeq: mode === "zero" ? 0 : 3 })
        );
      }

      yield* box.start(
        "already",
        mode === "noHost" ? mode : "normal",
        mode === "zero" ? 1 : 0
      );
      expect(box.pages).toEqual([]);
      expect(box.shown).toEqual([]);
      expect(box.confirms).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a retry without a cursor comes in full and never becomes just a list entry",
  () =>
    Effect.gen(function* retry() {
      const box = yield* setup(1, "retry");
      yield* box.start("one", "normal", 1);
      expect(box.bodies).toEqual(["old question"]);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(`${box.state}/earlier/tester.json`)).toBe(true);
      expect(box.shown).toEqual([]);
      expect(box.confirms).toEqual([]);
      expect(
        box.fake.calls.filter(({ nsid }) => nsid.endsWith(".deliver"))
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "a failed waiting query leaves a recovery pending and does not stall intake",
  () =>
    Effect.gen(function* unavailable() {
      const box = yield* setup(1);
      box.fault.query = true;
      yield* box.start("down");
      expect(box.shown).toHaveLength(0);
      box.fault.query = false;
      yield* box.start("back");
      expect(box.shown).toHaveLength(1);
      expect(yield* box.status(0)).toBe("listed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live(
  "110 quiet letters behind a front relay stay local, and the unnamed count returns on each start",
  () =>
    Effect.gen(function* phone() {
      const box = yield* setup(110, "phone");

      for (const session of ["first", "second"]) {
        yield* box.start(session);
        expect(box.shown.at(-1)?.content).toContain(
          "90 more. Run ratking inbox"
        );
        expect(box.shown.at(-1)?.triggerTurn).toBe(false);
        expect(box.confirms.at(-1)?.exceptions).toHaveLength(90);
        expect(yield* box.status(0)).toBe("waiting");
      }

      expect(box.shown).toHaveLength(2);
      expect(box.fake.sends).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);

it.live.each([false, true])(
  "a restored mailbox reusing a lower number cannot hide an unrelated retry (old head reused: %s)",
  (reuse) =>
    Effect.gen(function* rewind() {
      const box = yield* setup(3);
      yield* box.start("first");

      const row = yield* mail(box.who, 1, "delivered", {
        body: "after restore",
      });

      box.events.splice(0, box.events.length, row);
      box.storage.sql.exec("DELETE FROM messages");
      box.storage.sql.exec("DELETE FROM events");
      box.storage.sql.exec("DELETE FROM traffic_outbox");
      box.storage.sql.exec("DELETE FROM metadata WHERE key='waitingListing'");
      yield* box.store.transaction((tx) => {
        const { event } = row;
        tx.append({ ...event, $type: "sh.mschf.ratking.defs#messageEvent" });
        tx.put({
          admission: event.receipt,
          canonicalBytes: "restored",
          current: event.receipt,
          envelope: event.envelope,
        });

        if (reuse) {
          for (const { event: later } of box.rows.slice(1)) {
            tx.append({
              ...later,
              $type: "sh.mschf.ratking.defs#messageEvent",
            });
            tx.put({
              admission: later.receipt,
              canonicalBytes: "settled",
              current: { ...later.receipt, state: "acked" },
              envelope: later.envelope,
            });
          }
        }
      });
      yield* box.start("restored", "normal", 1);
      expect(box.shown).toHaveLength(1);
      expect(box.confirms).toHaveLength(1);
      expect(box.fake.calls.some(({ nsid }) => nsid.endsWith(".deliver"))).toBe(
        true
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000
);
