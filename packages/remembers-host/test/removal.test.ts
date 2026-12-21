import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Failure, Speaks, Store, emptyBooks } from "@rat-king/remembers";
import { hostRuntime, supervisor } from "@rat-king/remembers-host";
import {
  workerDeclaration,
  workerPrivateKeys,
} from "@rat-king/remembers-host/deployment";
import { SqlCells } from "@rat-king/remembers/sqlite";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Tracer,
} from "effect";
import { expect } from "vitest";

import type { HostConfig } from "../src/config.ts";
import { NoticeTransport } from "../src/notices.ts";
import { rebuild } from "./rebuild.ts";
import { application, deliver, replay } from "./retained.ts";

const off = (root: string): HostConfig => ({
  canary: null,
  canon: [],
  canonPaths: "[]",
  epoch: 0,
  from: Option.none(),
  idleMs: 1000,
  mailbox: "unused",
  mode: "off",
  observer: "unused",
  owner: "fixture",
  prefix: "fixture",
  projects: ["orchid"],
  root,
  rubric: "fixture",
  sliceBearer: Redacted.make("unused"),
  sliceUrl: "https://slice.invalid",
  threshold: 1,
  through: Option.none(),
  workerDid: "did:example:worker",
  workerUrl: "https://worker.invalid",
});

const seed = Effect.gen(function* seed() {
  const store = yield* Store;
  yield* store.start("done");
  yield* store.commit({ epoch: 0, key: "fixture", runId: "done", visit: 0 }, [
    {
      cites: [{ chunk_id: "one", end: 4, sha256: "a".repeat(64), start: 0 }],
      claim: {
        concepts: ["fixture"],
        defect: null,
        kind: "decision",
        privacy: "private",
        project: "orchid",
        recheck: "commit",
        sentence: "Keep the fixture.",
        type: "decision",
      },
      id: "kept",
      invalid_at: null,
      reobserved: [{ at: 0, conversation: "fixture" }],
      stability_days: 1,
      subject: { fixture: 1 },
      uses: [],
      valid_from: 0,
    },
  ]);
  yield* (yield* Speaks).send({
    encrypted: true,
    id: "report:done",
    kind: "report",
    payload: "{}",
    to: "fixture",
  });
  yield* store.finish("done", "cursor", emptyBooks());
  yield* store.start("ambiguous");
  yield* store.start("owed");
});

const retire = Effect.fn("Fixture.retire")(function* retire(transfer: boolean) {
  const control = yield* (yield* SqlCells).control();

  const pending = yield* control.query(
    "SELECT json FROM remembers_outbox WHERE json_extract(json,'$.sent') IS NOT 1 UNION ALL SELECT json FROM remembers_rechecks",
    []
  );

  if (pending.length > 0) {
    return yield* new Failure({ code: "pending", operation: "retire" });
  }

  const owed = yield* (yield* Store).owed();
  yield* control.execute(
    "CREATE TABLE IF NOT EXISTS handoff(id TEXT PRIMARY KEY, owner TEXT NOT NULL)",
    []
  );

  for (const id of owed) {
    if (transfer) {
      yield* control.execute(
        "INSERT OR IGNORE INTO handoff SELECT ?, 'recovery' FROM remembers_outbox WHERE id=? AND json_extract(json,'$.sent')=1",
        [id, `alarm:${id}`]
      );
    }

    const rows = yield* control.query(
      "SELECT json_quote(owner) AS json FROM handoff WHERE id=? AND owner='recovery'",
      [id]
    );

    if (rows.length !== 1) {
      return yield* new Failure({ code: "unassigned", operation: "retire" });
    }
  }

  return owed.toSorted();
});

const refused = (spans: readonly Tracer.Span[]) =>
  spans.some(
    ({ attributes, name, status }) =>
      name === "Fixture.retire" &&
      attributes.size === 0 &&
      "exit" in status &&
      Exit.isFailure(status.exit)
  );

const install = (
  app: ReturnType<typeof application>,
  config: HostConfig,
  transport: Layer.Layer<NoticeTransport>
) => {
  const { effects, handlers, resources, timers } = app;

  for (const resource of [
    "launchd:host",
    "main.ts",
    "worker-entry.ts",
    ...workerPrivateKeys,
    ...workerDeclaration.durable_objects.bindings.map(({ name }) => name),
    ...workerDeclaration.migrations.map(({ tag }) => tag),
  ]) {
    resources.add(resource);
  }

  handlers.set("night", () => {
    effects.wake += 1;
  });
  handlers.set("/plans", () => {
    effects.model += 1;
  });
  handlers.set("slice", () => {
    effects.poll += 1;
  });
  timers.set(86_400_000, () => {
    effects.send += 1;
  });

  const host = hostRuntime(config, transport);

  const audit = supervisor(
    config,
    () => Effect.die("unexpected model"),
    () => {
      throw new Error("unexpected poll");
    }
  ).pipe(Effect.provide(host));

  const disconnect = (transfer: boolean) =>
    retire(transfer).pipe(
      Effect.provide(host),
      Effect.tap(() =>
        Effect.sync(() => {
          handlers.clear();
          resources.clear();
          timers.clear();
        })
      )
    );

  return { audit, disconnect, host };
};

it.effect(
  "off audits debt; a host-free build reopens recall and the fixture recipient’s notice receipts",
  () =>
    Effect.gen(function* removal() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.makeDirectory(`${root}/remembers`, { mode: 0o700 });
      const config = off(root);
      const app = application();
      const attempts: string[] = [];
      const receipts = new Map<string, ReturnType<typeof deliver>>();
      let lost = false;

      const transport = Layer.succeed(
        NoticeTransport,
        NoticeTransport.of({
          prepare: ({ id }) => Effect.succeed(id),
          send: (wire) =>
            Effect.gen(function* send() {
              attempts.push(wire);
              app.effects.send += 1;
              const seq = deliver(root, wire);
              expect(seq).toBe(receipts.get(wire) ?? seq);
              receipts.set(wire, seq);

              if (!lost && wire === "alarm:ambiguous") {
                lost = true;

                return yield* new Failure({
                  code: "lost_ack",
                  operation: "send",
                });
              }

              return yield* Effect.void;
            }),
        })
      );

      const { audit, disconnect, host } = install(app, config, transport);
      const spans: Tracer.Span[] = [];

      const tracer = Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options);
          spans.push(span);

          return span;
        },
      });

      yield* seed.pipe(Effect.provide(host));
      const retained = yield* replay(root);
      expect(
        yield* Store.use((store) => store.cursor()).pipe(Effect.provide(host))
      ).toBe("cursor");
      expect(retained.hits.map(({ record }) => record.id)).toEqual(["kept"]);
      expect(retained.mail.receipt.seq).toBe(2);

      expect((yield* Effect.flip(audit)).code).toBe("lost_ack");
      expect(
        (yield* Effect.flip(disconnect(false).pipe(Effect.withTracer(tracer))))
          .code
      ).toBe("pending");
      expect(refused(spans)).toBe(true);
      expect(
        refused(spans.filter(({ name }) => name !== "Fixture.retire"))
      ).toBe(false);
      yield* audit;
      expect((yield* Effect.flip(disconnect(false))).code).toBe("unassigned");
      expect(app.resources.has("SCHEDULE")).toBe(true);
      expect(yield* disconnect(true)).toEqual(["ambiguous", "owed"]);
      expect(attempts.toSorted()).toEqual([
        "alarm:ambiguous",
        "alarm:ambiguous",
        "alarm:owed",
        "report:done",
      ]);
      expect(receipts.size).toBe(3);
      expect(app.effects).toEqual({ model: 0, poll: 0, send: 4, wake: 0 });
      expect(app.probe()).toEqual({
        actions: [],
        effects: { model: 0, poll: 0, send: 4, wake: 0 },
        plan: [],
        queue: "absent",
        route: "absent",
        subscription: "absent",
        timers: 0,
      });
      const notices = [...receipts].map(([wire, seq]) => ({ seq, wire }));
      expect(retained.notices).toEqual([{ seq: 1, wire: "report:done" }]);
      yield* rebuild(root, { ...retained, notices });

      const attached = install(app, config, transport);
      yield* attached.audit;
      expect(yield* attached.disconnect(false)).toEqual(["ambiguous", "owed"]);
      expect(attempts).toHaveLength(4);
      expect(
        yield* Store.use((store) => store.cursor()).pipe(Effect.provide(host))
      ).toBe("cursor");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);
