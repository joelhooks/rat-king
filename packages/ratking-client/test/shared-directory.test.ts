/* oxlint-disable typescript/promise-function-async -- fast-check commands bridge into the existing Effect test context. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type { PeerDocument } from "@rat-king/mailbox-client";
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import { Settings } from "../src/config.ts";
import { Directory, directoryLayer } from "../src/directory.ts";

const names = ["fixture/ash", "fixture/birch", "fixture/maple"] as const;

type Name = (typeof names)[number];

const threads = [0, 1, 2] as const;

type Key = "A" | "B";

const didOf = (name: Name) =>
  `did:web:${name.replace("/", "-")}.example.invalid`;

const documentOf = (name: Name, key: Key): PeerDocument => {
  const did = didOf(name);

  const publicKeyJwk = {
    crv: "P-256",
    kty: "EC",
    x: key.repeat(43),
    y: key.repeat(43),
  } as const;

  return {
    authentication: [`${did}#atproto`],
    id: did,
    keyAgreement: [`${did}#encryption`],
    verificationMethod: [
      { controller: did, id: `${did}#atproto`, publicKeyJwk },
      { controller: did, id: `${did}#encryption`, publicKeyJwk },
    ],
  };
};

type Known = ReadonlyMap<Name, Key>;

type Parents = ReadonlyMap<Name, Key>;

const parentOf = (parents: Parents, name: Name) => {
  const key = parents.get(name);

  return key === undefined
    ? undefined
    : { name: "fixture/parent", session: `session-${key}` };
};

const entriesOf = (known: Known, parents: Parents) =>
  Object.fromEntries(
    [...known].map(([name, key]) => {
      const parent = parentOf(parents, name);

      return [
        name,
        {
          did: didOf(name),
          document: documentOf(name, key),
          ...(parent === undefined ? undefined : { parent }),
        },
      ];
    })
  );

const settingsOf = (state: string) =>
  Layer.succeed(Settings, {
    askTimeoutMs: 1000,
    didTemplate: "did:web:{agent}.example.invalid",
    directory: `${state}/directory.json`,
    documents: [],
    encrypt: false,
    endpoint: "https://mailbox.example.invalid",
    issuer: Option.none(),
    refuse: [],
    relays: [],
    reserved: {},
    secretsCommand: "unused",
    serviceDid: "did:web:mailbox.example.invalid",
    state,
  });

const openThread = (state: string) =>
  Layer.build(directoryLayer.pipe(Layer.provide(settingsOf(state)))).pipe(
    Effect.map((context) => Context.get(context, Directory))
  );

const readerAt = (
  readers: readonly (typeof Directory.Service)[],
  thread: (typeof threads)[number]
) => {
  const reader = readers[thread];

  if (reader === undefined) {
    throw new Error("Missing thread");
  }

  return reader;
};

const written = 1_767_225_600;

const rig = Effect.gen(function* rig() {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();
  const file = `${state}/directory.json`;

  const write = (raw: string) =>
    fs
      .writeFileString(file, raw)
      .pipe(Effect.andThen(fs.utimes(file, written, written)));

  return {
    file,
    fs,
    readers: yield* Effect.replicateEffect(openThread(state), threads.length),
    state,
    write,
    writeKnown: (known: Known, parents: Parents = new Map()) =>
      write(JSON.stringify(entriesOf(known, parents))),
  };
});

const Step = Schema.Union([
  Schema.Struct({
    does: Schema.Literal("record"),
    key: Schema.Literals(["A", "B"]),
    name: Schema.Literals(names),
    thread: Schema.Literals(threads),
  }),
  Schema.Struct({
    does: Schema.Literals(["new key", "new parent", "removed"]),
    name: Schema.Literals(names),
  }),
  Schema.Struct({
    does: Schema.Literal("retire"),
    name: Schema.Literals(names),
    thread: Schema.Literals(threads),
  }),
  Schema.Struct({
    does: Schema.Literals(["half written", "invalid", "missing", "repaired"]),
  }),
]);

interface Model {
  readonly known: Map<Name, Key>;
  readonly parents: Map<Name, Key>;
  readonly retired: Set<Name>;
  readable: boolean;
}

type Rig = Effect.Success<typeof rig>;

const expectSeen = (model: Model, reader: typeof Directory.Service) =>
  Effect.gen(function* seen() {
    const known: Known = model.readable ? model.known : new Map();

    expect(
      (yield* reader.list).map(({ name, parent }) => [name, parent])
    ).toEqual(
      names.flatMap((name) =>
        known.has(name) ? [[name, parentOf(model.parents, name)]] : []
      )
    );

    for (const name of names) {
      const key = known.get(name);
      const found = yield* reader.resolve(name).pipe(Effect.option);

      expect(Option.getOrUndefined(found)?.document).toEqual(
        key === undefined ? undefined : documentOf(name, key)
      );
      expect(Option.getOrUndefined(found)?.parent).toEqual(
        key === undefined ? undefined : parentOf(model.parents, name)
      );
      expect(Option.getOrUndefined(yield* reader.nameOf(didOf(name)))).toBe(
        key === undefined ? undefined : name
      );
    }

    expect(
      new Map((yield* reader.documents).map((value) => [value.id, value]))
    ).toEqual(
      new Map(
        [...known].map(([name, key]) => [didOf(name), documentOf(name, key)])
      )
    );
    expect(new Set(Object.keys(yield* reader.retired))).toEqual(model.retired);
  });

const act = (step: typeof Step.Type, model: Model, real: Rig) =>
  Effect.gen(function* take() {
    switch (step.does) {
      case "record": {
        const outcome = yield* readerAt(real.readers, step.thread)
          .record(step.name, documentOf(step.name, step.key))
          .pipe(Effect.flip, Effect.option);

        expect(Option.getOrUndefined(outcome)?.reason).toBe(
          model.readable
            ? undefined
            : "Local identity directory is unreadable; nothing was written"
        );

        if (model.readable) {
          model.known.set(step.name, step.key);
        }

        return;
      }

      case "retire": {
        yield* readerAt(real.readers, step.thread).recordRetired(step.name);
        model.retired.add(step.name);

        return;
      }

      case "new key": {
        const key = model.known.get(step.name);

        if (key !== undefined) {
          model.known.set(step.name, key === "A" ? "B" : "A");
        }

        break;
      }

      case "new parent": {
        if (model.known.has(step.name)) {
          const parent = model.parents.get(step.name);

          model.parents.set(step.name, parent === "A" ? "B" : "A");
        }

        break;
      }

      case "removed": {
        model.known.delete(step.name);
        model.parents.delete(step.name);
        break;
      }

      case "missing": {
        yield* real.fs.remove(real.file, { force: true });
        model.known.clear();
        model.parents.clear();
        model.readable = true;

        return;
      }

      case "half written": {
        const raw = JSON.stringify(entriesOf(model.known, model.parents));

        yield* real.write(raw.slice(0, Math.ceil(raw.length / 2)));
        model.readable = false;

        return;
      }

      case "invalid": {
        yield* real.write(JSON.stringify({ [names[0]]: { did: "nobody" } }));
        model.readable = false;

        return;
      }

      case "repaired": {
        break;
      }

      default: {
        throw new Error("Unknown step");
      }
    }

    yield* real.writeKnown(model.known, model.parents);
    model.readable = true;
  });

it.effect.prop(
  "every thread's next lookup shows each added, re-keyed, removed, retired or re-parented name, even at the same file size and time, and a bad file is reported to all and forgotten once repaired",
  [Schema.Array(Step).check(Schema.isMaxLength(12))],
  ([steps]) =>
    Effect.gen(function* everyThread() {
      const real = yield* rig;
      const services = yield* Effect.context<FileSystem.FileSystem>();

      const commands = steps.map((step): AsyncCommand<Model, Rig> => ({
        check: () => true,
        run: (model, actual) =>
          // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- asyncModelRun requires a Promise per command; this reuses the scoped Effect test services.
          Effect.runPromiseWith(services)(
            act(step, model, actual).pipe(
              Effect.andThen(
                Effect.forEach(
                  actual.readers,
                  (reader) => expectSeen(model, reader),
                  { concurrency: "unbounded", discard: true }
                )
              )
            )
          ),
        toString: () => JSON.stringify(step),
      }));

      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({
            model: {
              known: new Map(),
              parents: new Map(),
              readable: true,
              retired: new Set<Name>(),
            },
            real,
          }),
          commands
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 60 } }
);

const partsOf = (value: PeerDocument) => [
  value,
  value.authentication,
  value.keyAgreement,
  value.verificationMethod,
  ...value.verificationMethod.flatMap((method) => [
    method,
    method.publicKeyJwk,
  ]),
];

it.effect.prop(
  "all threads hold one copy that none of them can alter, and a change to one name replaces only that name",
  [Schema.Literals(names), Schema.Literals(threads)],
  ([changed, first]) =>
    Effect.gen(function* oneCopy() {
      const { readers, writeKnown } = yield* rig;
      const known = new Map<Name, Key>(names.map((name) => [name, "A"]));

      yield* writeKnown(known);

      const held = yield* readerAt(readers, first).documents;

      for (const reader of readers) {
        const mine = yield* reader.documents;

        expect(mine.every((value, index) => value === held[index])).toBe(true);

        const { document } = yield* reader.resolve(changed);

        for (const part of [...held, document].flatMap(partsOf)) {
          for (const field of Object.keys(part)) {
            expect(Reflect.set(part, field, "altered")).toBe(false);
          }

          expect(Reflect.set(part, "extra", "altered")).toBe(false);
        }
      }

      known.set(changed, "B");
      yield* writeKnown(known);

      for (const reader of readers) {
        const after = yield* reader.documents;

        expect(after).toEqual(
          names.map((name) => documentOf(name, name === changed ? "B" : "A"))
        );
        expect(after.map((value, index) => value === held[index])).toEqual(
          names.map((name) => name !== changed)
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 9 } }
);

it.effect.prop(
  "a thread that hangs or is cancelled in the middle of a read holds up no other thread",
  [Schema.Literals(["before the file", "after the file"]), Schema.Boolean],
  ([stuck, changes]) =>
    Effect.gen(function* cancelled() {
      const { fs, readers, state, writeKnown } = yield* rig;
      const reached = yield* Deferred.make<"reading">();
      let hang = true;

      const wait = Effect.suspend(() =>
        hang
          ? Deferred.succeed(reached, "reading").pipe(
              Effect.andThen(Effect.never)
            )
          : Effect.void
      );

      const victim = yield* openThread(state).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            stuck === "before the file"
              ? wait.pipe(Effect.andThen(fs.readFileString(path, encoding)))
              : fs.readFileString(path, encoding).pipe(Effect.tap(() => wait)),
        })
      );

      const known = new Map<Name, Key>([["fixture/ash", "A"]]);

      yield* writeKnown(known);

      const fiber = yield* Effect.forkScoped(victim.resolve("fixture/ash"));

      yield* Deferred.await(reached);

      const others = Effect.forEach(
        readers,
        (reader) =>
          expectSeen(
            { known, parents: new Map(), readable: true, retired: new Set() },
            reader
          ),
        { concurrency: "unbounded" }
      ).pipe(Effect.timeout("4 seconds"), TestClock.withLive);

      yield* others;

      if (changes) {
        known.set("fixture/ash", "B");
        yield* writeKnown(known);
      }

      yield* Fiber.interrupt(fiber);
      yield* others;

      hang = false;
      yield* expectSeen(
        { known, parents: new Map(), readable: true, retired: new Set() },
        victim
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
