import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import {
  askRunning,
  checkLoginOrder,
  LOGIN_WAIT_MS,
  publishInOrder,
} from "../../../stacks/nest/login-order.ts";
import type { LoginBuild } from "../../../stacks/nest/login-order.ts";
import { observeAttempt } from "../../../stacks/nest/ship-attempt.ts";
import type { ShipAttempt } from "../../../stacks/nest/ship-config.ts";
import { sanitizeCandidateStderr } from "../../../stacks/nest/ship-diagnostics.ts";

const START = 1_800_000_000_000;

const MINUTE = 60_000;

const kinds = {
  both: ["tokens", "tokens_by_expiry"],
  new: ["tokens_by_expiry"],
  old: ["tokens"],
} as const;

type Statement = Pick<LoginBuild, "commit" | "tables">;

const build = (kind: keyof typeof kinds, commit: string): Statement => ({
  commit: commit.repeat(40),
  tables: kinds[kind],
});

const conflict = (left: Statement, right: Statement) =>
  !left.tables.some((table) => right.tables.includes(table));

const equal = (left: Statement | undefined, right: Statement) =>
  left?.commit === right.commit && left.tables === right.tables;

const Kind = Schema.Literals(["both", "new", "old"]);

const Commit = Schema.Literals(["a", "b", "c", "d", "e"]);

const deployFields = {
  answers: Schema.Literals(["now", "now", "before", "none", "none"]),
  commit: Commit,
  ends: Schema.Literals(["confirmed", "confirmed", "crash", "late", "never"]),
  kind: Kind,
};

const Other = Schema.Struct(deployFields);

const Deploy = Schema.TaggedStruct("Deploy", {
  ...deployFields,
  other: Schema.NullOr(
    Schema.Struct({
      deploy: Other,
      when: Schema.Literals(["checked", "publishing"]),
    })
  ),
});

const Step = Schema.Union([
  Deploy,
  Deploy,
  Deploy,
  Schema.TaggedStruct("Arrive", {}),
  Schema.TaggedStruct("ClockBack", {
    minutes: Schema.Literals([1, 4, 30]),
  }),
  Schema.TaggedStruct("LoseRecord", { damaged: Schema.Boolean }),
  Schema.TaggedStruct("OldCodeDeploys", { commit: Commit }),
  Schema.TaggedStruct("Wait", { minutes: Schema.Literals([1, 2, 4, 5]) }),
]);

interface Run {
  readonly build: Statement;
  readonly checked: boolean;
  readonly from: number;
  readonly known: boolean;
  readonly to: number | undefined;
}

interface Model {
  blind: readonly Statement[];
  elapsed: number;
  lost: boolean;
  past: readonly Statement[];
  runs: readonly Run[];
  sure: Statement | undefined;
  underway: readonly Statement[];
  unsettled: readonly Statement[];
  wall: number;
}

interface Real {
  readonly directory: string;
  readonly files: Layer.Layer<FileSystem.FileSystem>;
}

const filesInMemory = () => {
  const files = new Map<string, string>();
  const empty = FileSystem.makeNoop({});

  const read = (path: string) =>
    Effect.suspend(() => {
      const text = files.get(path);

      return text === undefined
        ? empty.readFileString(path)
        : Effect.succeed(text);
    });

  return FileSystem.layerNoop({
    readFileString: read,
    remove: (path) =>
      Effect.sync(() => {
        files.delete(path);
      }),
    rename: (from, to) =>
      Effect.map(read(from), (text) => {
        files.set(to, text);
        files.delete(from);
      }),
    writeFileString: (path, text) =>
      Effect.sync(() => {
        files.set(path, text);
      }),
  });
};

const serve = (model: Model, next: Statement, checked: boolean) => {
  model.runs = [
    ...model.runs.map((run) =>
      run.to === undefined ? { ...run, to: model.elapsed } : run
    ),
    {
      build: next,
      checked: checked && !model.blind.includes(next),
      from: model.elapsed,
      known: checked,
      to: undefined,
    },
  ];
};

const after = (builds: readonly Statement[], target: Statement) =>
  builds.slice(builds.indexOf(target) + 1);

const looksLate = (model: Model, answer: Statement | undefined) => {
  const first = model.past.findIndex((earlier) => equal(answer, earlier));

  const overtaken = model.runs
    .slice(0, -1)
    .some((run) => model.past.indexOf(run.build) > first);

  const again = model.past
    .slice(first + 1)
    .some((earlier) => equal(answer, earlier));

  return !model.lost && (overtaken || again);
};

const answered = (model: Model) => {
  const serving = model.runs.at(-1);

  if (looksLate(model, serving?.build)) {
    return;
  }

  const forgotten = model.lost && serving?.checked !== true;

  model.runs = model.runs.map((run) =>
    run === serving
      ? { ...run, known: true }
      : { ...run, known: run.known && !forgotten }
  );

  if (serving !== undefined && !equal(model.sure, serving.build)) {
    const settled = model.unsettled.findIndex((late) =>
      equal(late, serving.build)
    );

    model.unsettled = model.unsettled.slice(settled + 1);
    model.sure = serving.build;
  }
};

const answerOf = (
  model: Model,
  answers: (typeof Other.Type)["answers"]
): Statement | undefined => {
  const serving = model.runs.at(-1);

  if (answers === "now") {
    return serving?.build;
  }

  const before = model.runs.at(-2);

  const answersLate =
    answers === "before" &&
    !model.lost &&
    before?.known === true &&
    serving !== undefined &&
    model.past.includes(before.build) &&
    (!model.unsettled.includes(before.build) ||
      model.unsettled.includes(serving.build)) &&
    model.past.indexOf(before.build) < model.past.indexOf(serving.build) &&
    model.elapsed - serving.from <= MINUTE;

  return answersLate ? before.build : undefined;
};

const expectOrder = (model: Model, target: Statement) => {
  for (const run of model.runs) {
    const recent =
      run.to === undefined || model.elapsed - run.to < LOGIN_WAIT_MS;

    expect(recent && run.known && conflict(run.build, target)).toBe(false);
  }

  for (const waiting of model.underway) {
    expect(conflict(waiting, target)).toBe(false);
  }
};

const expectHeldUp = Effect.fn("Test.loginOrder.heldUp")(function* heldUp(
  model: Model,
  real: Real,
  step: typeof Other.Type,
  message: string
) {
  const target = build(step.kind, step.commit);
  const serving = model.runs.at(-1)?.build;

  expect(step.kind).not.toBe("both");
  expect(message).toContain("Login order: ");
  const until = /waits until (?<at>\S+)\. /u.exec(message)?.groups?.at;

  if (until !== undefined) {
    const at = Date.parse(until);
    expect(at).toBeGreaterThan(model.wall);
    expect(model.underway.some((late) => conflict(late, target))).toBe(false);
    expect(at).toBeLessThanOrEqual(model.wall + LOGIN_WAIT_MS);
    yield* TestClock.setTime(at);

    const answer =
      step.answers === "now" && !looksLate(model, serving)
        ? Option.fromUndefinedOr(serving)
        : Option.none<Statement>();

    const later = yield* checkLoginOrder(
      real.directory,
      Effect.succeed(answer),
      target
    ).pipe(Effect.exit);

    expect(Exit.isSuccess(later)).toBe(true);
    yield* TestClock.setTime(model.wall);
  } else if (step.answers === "now" && !looksLate(model, serving)) {
    expect(
      [...model.unsettled, ...(serving === undefined ? [] : [serving])].some(
        (other) => conflict(other, target)
      )
    ).toBe(true);
  }
});

const deployStep = Effect.fn("Test.loginOrder.deploy")(function* deployStep(
  model: Model,
  real: Real,
  step: typeof Other.Type,
  meanwhile: {
    readonly checked: Effect.Effect<
      void,
      never,
      FileSystem.FileSystem | TestClock.TestClock
    >;
    readonly publishing: Effect.Effect<
      void,
      never,
      FileSystem.FileSystem | TestClock.TestClock
    >;
  }
) {
  const target = build(step.kind, step.commit);

  const checked = yield* checkLoginOrder(
    real.directory,
    Effect.succeed(Option.fromUndefinedOr(answerOf(model, step.answers))),
    target
  ).pipe(Effect.result);

  if (step.answers === "now") {
    answered(model);
  } else if (model.lost) {
    model.runs = model.runs.map((run) => ({ ...run, known: false }));
  }

  model.lost = false;

  if (Result.isFailure(checked)) {
    yield* expectHeldUp(model, real, step, checked.failure.message);

    return;
  }

  expectOrder(model, target);
  yield* meanwhile.checked;
  let published = false;

  const result = yield* publishInOrder(
    checked.success,
    Effect.gen(function* publish() {
      published = true;
      expectOrder(model, target);

      if (model.runs.at(-1)?.known !== true) {
        model.blind = [...model.blind, target];
      }

      model.past = [...model.past, target];
      model.unsettled = [...model.unsettled, target];
      model.underway = [...model.underway, target];
      yield* meanwhile.publishing;

      if (step.ends === "never") {
        model.underway = model.underway.filter((other) => other !== target);

        return yield* Effect.fail("not published");
      }

      if (step.ends === "late") {
        return yield* Effect.fail("no answer in time");
      }

      model.underway = after(model.underway, target);
      serve(model, target, true);

      if (step.ends === "crash") {
        return yield* Effect.die("stopped");
      }

      model.unsettled = after(model.unsettled, target);
      model.sure = target;

      return yield* Effect.void;
    })
  ).pipe(Effect.exit);

  expect(Exit.isSuccess(result)).toBe(published && step.ends === "confirmed");

  if (!published) {
    const refusal = Exit.getCause(result).pipe(
      Option.flatMap(Cause.findErrorOption)
    );

    yield* expectHeldUp(
      model,
      real,
      { ...step, answers: "none" },
      Option.isSome(refusal) ? String(refusal.value) : ""
    );
  }
});

const runDeploy = (
  model: Model,
  real: Real,
  { other, ...step }: typeof Deploy.Type
) => {
  const quiet = { checked: Effect.void, publishing: Effect.void };

  if (other === null) {
    return deployStep(model, real, step, quiet);
  }

  const overlaps =
    other.when === "checked" ||
    step.ends === "confirmed" ||
    step.ends === "never";

  return deployStep(model, real, step, {
    ...quiet,
    ...(overlaps && {
      [other.when]: deployStep(model, real, other.deploy, quiet),
    }),
  });
};

const stepCommand = (step: typeof Step.Type): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.loginOrder.step")(
    function* runStep(model: Model, real: Real) {
      const fs = yield* FileSystem.FileSystem;
      const file = `${real.directory}/login-order.json`;
      yield* TestClock.setTime(model.wall);

      yield* Match.value(step).pipe(
        Match.tagsExhaustive({
          Arrive: () =>
            Effect.sync(() => {
              const [first, ...rest] = model.underway;

              if (first !== undefined) {
                serve(model, first, true);
                model.underway = rest;
              }
            }),
          ClockBack: ({ minutes }) =>
            Effect.sync(() => {
              model.wall -= minutes * MINUTE;
            }),
          Deploy: (deploy) => runDeploy(model, real, deploy),
          LoseRecord: ({ damaged }) =>
            Effect.gen(function* loseRecord() {
              yield* damaged
                ? fs.writeFileString(file, '{"builds":[{"commit":')
                : fs.remove(file, { force: true });
              model.lost = true;
              model.past = model.runs.slice(-1).map((run) => run.build);
              model.underway = [];
              model.unsettled = [];
              model.sure = undefined;
            }),
          OldCodeDeploys: ({ commit }) =>
            Effect.sync(() => {
              const byHand = build("old", commit);
              serve(model, byHand, false);
              model.past = [...model.past, byHand];
              model.underway = [];
            }),
          Wait: ({ minutes }) =>
            Effect.sync(() => {
              model.elapsed += minutes * MINUTE;
              model.wall += minutes * MINUTE;
            }),
        })
      );
    },
    (effect, _model, { files }) =>
      Effect.provide(effect, Layer.merge(files, TestClock.layer())),
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () => JSON.stringify(step),
});

it.effect.prop(
  "no build goes out while one that shares no login table may still run or ran in the last five minutes, a build that writes both always goes out, and a wait ends within five minutes, also if the mailbox answers late or another deploy runs at the same time",
  {
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(3), Schema.isMaxLength(16))
    ),
  },
  ({ steps }) =>
    Effect.promise(
      asyncModelRun.bind(
        undefined,
        () => ({
          model: {
            blind: [],
            elapsed: 0,
            lost: true,
            past: [build("old", "a")],
            runs: [
              {
                build: build("old", "a"),
                checked: false,
                from: 0,
                known: true,
                to: undefined,
              },
            ],
            sure: undefined,
            underway: [],
            unsettled: [],
            wall: START,
          },
          real: { directory: "/state", files: filesInMemory() },
        }),
        steps.map(stepCommand)
      )
    ),
  { arbitrary: { runs: 3000 } }
);

const workspace = Effect.gen(function* workspace() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* TestClock.setTime(START);

  const go = (target: Statement, from: Option.Option<Statement>) =>
    checkLoginOrder(directory, Effect.succeed(from), target);

  return { directory, fs, go };
});

const asShip = (events: string, sha: string) => {
  const attempt: typeof ShipAttempt.Type = {
    events,
    restart: {
      lock: `${events}.lock`,
      marker: `${events}.marker`,
      unit: "rat-king-celld.service",
      units: ["rat-king-storage-retention.service"],
    },
    sha,
  };

  return ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      RAT_KING_SHIP_ATTEMPT: JSON.stringify(attempt),
    })
  );
};

it.effect(
  "going back from the second release: straight to today's code is refused with the revert that works, the revert goes out at once, and today's code waits five minutes and then goes",
  () =>
    Effect.gen(function* goBack() {
      const { directory, fs, go } = yield* workspace;
      const today = build("old", "a");
      const first = build("both", "b");
      const second = build("new", "c");
      const reverted = build("both", "d");
      const events = `${directory}/events.jsonl`;

      yield* go(first, Option.some(today)).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );
      yield* TestClock.adjust("5 minutes");
      yield* go(second, Option.some(first)).pipe(
        Effect.flatMap((checked) =>
          publishInOrder(checked, Effect.fail("timed out")).pipe(Effect.exit)
        )
      );
      yield* TestClock.adjust("1 hour");

      for (const answer of [Option.none(), Option.some(first)]) {
        const refused = yield* go(today, answer).pipe(Effect.flip);
        expect(refused.message).toBe(
          "Login order: aaaaaaaaaaaa (tokens) refused, because cccccccccccc (tokens_by_expiry) may still be running. They keep used logins in different tables, so a used login could work a second time for about a minute. Next: git revert --no-edit bbbbbbbbbbbb..origin/main, land and ship that, then deploy this one 5 minutes after it is live. To go ahead anyway, write the full commit into login-order-override in the state directory and deploy again."
        );
      }

      yield* go(reverted, Option.some(second)).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );
      yield* TestClock.adjust("1 minute");
      yield* fs.writeFileString(events, "");

      const waits = yield* go(today, Option.some(reverted)).pipe(
        Effect.provide(asShip(events, today.commit)),
        Effect.flip
      );

      expect(waits.message).toContain("waits until 2027-01-15T09:10:00.000Z.");

      const shown = sanitizeCandidateStderr(
        `noise\n  FleetError: ${waits.message}\n    at Only a matching file may be adopted`
      );

      expect(shown).toBe(
        `${waits.message}; Only a matching file may be adopted`
      );
      expect(
        yield* observeAttempt(events, { code: 1, stderrTail: shown })
      ).toMatchObject({
        result: "deferred",
        retryAt: (START + 70 * MINUTE) / 1000,
        stderrTail: `candidate deploy exited 1: ${shown}`,
      });

      yield* TestClock.adjust("4 minutes");
      yield* go(today, Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "the same commit answering before and after a failed redeploy doesn't prove that a publish in between is gone",
  () =>
    Effect.gen(function* sameCommit() {
      const { go } = yield* workspace;
      const bridge = build("both", "a");
      const second = build("new", "b");
      const today = build("old", "c");

      yield* go(bridge, Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );

      for (const target of [second, bridge]) {
        yield* go(target, Option.some(bridge)).pipe(
          Effect.flatMap((checked) =>
            publishInOrder(checked, Effect.fail("timed out")).pipe(Effect.exit)
          )
        );
      }

      yield* TestClock.adjust("1 hour");
      const refused = yield* go(today, Option.some(bridge)).pipe(Effect.flip);
      expect(refused.message).toContain(
        "because bbbbbbbbbbbb (tokens_by_expiry) may still be running."
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "the way past a refusal works for the commit it names until that commit is deployed, once, and the receipt says so",
  () =>
    Effect.gen(function* override() {
      const { directory, fs, go } = yield* workspace;
      const today = build("old", "a");
      const second = build("new", "b");
      const other = build("new", "c");
      const file = `${directory}/login-order-override`;
      const events = `${directory}/events.jsonl`;
      yield* fs.writeFileString(events, "");
      yield* fs.writeFileString(file, `${second.commit}\n`);

      const refused = yield* go(other, Option.some(today)).pipe(Effect.flip);
      expect(refused.message).toContain(
        "Next: ship a build that writes tokens and tokens_by_expiry, then"
      );
      expect(yield* fs.exists(file)).toBe(true);

      const attempt = go(second, Option.some(today)).pipe(
        Effect.provide(asShip(events, second.commit))
      );

      yield* attempt.pipe(
        Effect.flatMap((checked) =>
          publishInOrder(checked, Effect.fail("timed out")).pipe(Effect.exit)
        )
      );
      expect(yield* fs.exists(file)).toBe(true);
      yield* attempt.pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );
      expect(yield* fs.exists(file)).toBe(false);

      const receipt = yield* observeAttempt(events, {
        code: 0,
        stderrTail: undefined,
      });

      expect(receipt.result).toBe("success");
      expect(receipt.override).toContain(
        "Login order: bbbbbbbbbbbb (tokens_by_expiry) refused, because aaaaaaaaaaaa (tokens) may still be running."
      );

      yield* go(today, Option.some(second)).pipe(Effect.flip);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "the way past a refusal doesn't outlive the next deploy, even if the record can't be saved or the first deploy was cut off",
  () =>
    Effect.gen(function* gone() {
      const { directory, fs, go } = yield* workspace;
      const today = build("old", "a");
      const second = build("new", "b");
      const bridge = build("both", "c");
      const file = `${directory}/login-order-override`;
      const blocked = `${directory}/login-order.json.next`;

      const ship = (target: Statement, from: Statement, work = Effect.void) =>
        go(target, Option.some(from)).pipe(
          Effect.flatMap((checked) => publishInOrder(checked, work)),
          Effect.exit
        );

      yield* fs.writeFileString(file, second.commit);
      yield* ship(second, today, Effect.die("cut off"));
      expect(yield* fs.exists(file)).toBe(true);
      yield* ship(bridge, second);
      expect(yield* fs.exists(file)).toBe(false);

      yield* fs.writeFileString(file, bridge.commit);
      yield* ship(bridge, bridge, Effect.orDie(fs.makeDirectory(blocked)));
      expect(yield* fs.exists(file)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a shortened commit doesn't go past a refusal, and the five minutes count from when the mailbox first names a build whose publish failed",
  () =>
    Effect.gen(function* exact() {
      const { directory, fs, go } = yield* workspace;
      const today = build("old", "a");
      const second = build("new", "b");
      const bridge = build("both", "c");

      yield* fs.writeFileString(
        `${directory}/login-order-override`,
        second.commit.slice(0, 12)
      );
      yield* go(second, Option.some(today)).pipe(Effect.flip);

      yield* go(bridge, Option.some(second)).pipe(
        Effect.flatMap((checked) =>
          publishInOrder(checked, Effect.fail("timed out"))
        ),
        Effect.flip
      );
      yield* TestClock.adjust("1 hour");
      const waits = yield* go(today, Option.some(bridge)).pipe(Effect.flip);
      expect(waits.message).toContain("waits until 2027-01-15T09:05:00.000Z.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "an answer naming the build before the last changeover doesn't end the build that is live, but counts again after five minutes",
  () =>
    Effect.gen(function* lateAnswer() {
      const { go } = yield* workspace;
      const today = build("old", "a");
      const bridge = build("both", "b");
      const second = build("new", "c");

      for (const [target, from] of [
        [bridge, today],
        [second, bridge],
      ] as const) {
        yield* TestClock.adjust("5 minutes");
        yield* go(target, Option.some(from)).pipe(
          Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
        );
      }

      yield* TestClock.adjust("1 minute");

      const again = go(bridge, Option.some(bridge)).pipe(
        Effect.flatMap((checked) =>
          publishInOrder(checked, Effect.fail("timed out"))
        ),
        Effect.flip
      );

      yield* again;
      yield* again;
      yield* TestClock.adjust("5 minutes");
      const refused = yield* go(today, Option.none()).pipe(Effect.flip);

      expect(refused.message).toContain(
        "because cccccccccccc (tokens_by_expiry) may still be running."
      );

      const byHand = yield* go(second, Option.some(today)).pipe(Effect.flip);

      expect(byHand.message).toContain(
        "because aaaaaaaaaaaa (tokens) may still be running."
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "of two deploys at the same time, the one that finishes last counts as running, whichever started first",
  () =>
    Effect.gen(function* overtaken() {
      const { go } = yield* workspace;
      const second = build("new", "c");

      const quick = go(build("both", "b"), Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );

      yield* go(second, Option.none()).pipe(
        Effect.flatMap((checked) =>
          publishInOrder(checked, Effect.orDie(quick))
        )
      );
      yield* TestClock.adjust("5 minutes");

      const refused = yield* go(build("old", "a"), Option.none()).pipe(
        Effect.flip
      );

      expect(refused.message).toContain(
        "because cccccccccccc (tokens_by_expiry) may still be running."
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a deploy published while another still waits for the mailbox to answer isn't dropped from the record",
  () =>
    Effect.gen(function* asking() {
      const { directory, go } = yield* workspace;
      const bridge = build("both", "b");
      const second = build("new", "c");

      yield* go(bridge, Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );

      const meanwhile = go(second, Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void)),
        Effect.orDie,
        Effect.as(Option.none<Statement>())
      );

      const refused = yield* checkLoginOrder(
        directory,
        meanwhile,
        build("old", "a")
      ).pipe(Effect.flip);

      expect(refused.message).toContain(
        "because cccccccccccc (tokens_by_expiry) may still be running."
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a deploy cut off while it saves the record leaves the last record in force and the next one can save its own",
  () =>
    Effect.gen(function* cutOff() {
      const { fs, go } = yield* workspace;
      const second = build("new", "b");

      yield* go(second, Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );

      const died = yield* go(second, Option.none()).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, text, options) =>
            fs
              .writeFileString(path, text.slice(0, 20), options)
              .pipe(Effect.andThen(Effect.die("cut off"))),
        }),
        Effect.exit
      );

      expect(Exit.hasDies(died)).toBe(true);

      const refused = yield* go(build("old", "a"), Option.none()).pipe(
        Effect.flip
      );

      expect(refused.message).toContain(
        "because bbbbbbbbbbbb (tokens_by_expiry) may still be running."
      );

      yield* go(build("both", "c"), Option.none()).pipe(
        Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("a build may be named the way a stage names it", () =>
  Effect.gen(function* names() {
    const { go } = yield* workspace;
    const target = { ...build("old", "a"), commit: "1.2.3+local" };

    yield* go(target, Option.none()).pipe(
      Effect.flatMap((checked) => publishInOrder(checked, Effect.void))
    );

    const refused = yield* go(build("new", "b"), Option.none()).pipe(
      Effect.flip
    );

    expect(sanitizeCandidateStderr(refused.message)).toBe(refused.message);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  [{ commit: "a", loginTables: ["one", "two"], version: "1" }, ["one", "two"]],
  [{ commit: "a", version: "1" }, ["tokens"]],
  [{ loginTables: ["one"] }, undefined],
  ["not a build", undefined],
] as const)(
  "a build that answers %j is taken to write %j",
  ([answer, tables]) =>
    Effect.gen(function* ask() {
      let asked = 0;

      const running = yield* askRunning("http://mailbox.invalid").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              asked += 1;

              return HttpClientResponse.fromWeb(
                request,
                asked === 1
                  ? new Response("busy", { status: 503 })
                  : Response.json(answer)
              );
            })
          )
        )
      );

      expect(Option.getOrUndefined(running)).toEqual(
        tables === undefined ? undefined : { commit: "a", tables }
      );
    })
);
