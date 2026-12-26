import { Clock, DateTime, Effect, FileSystem, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { RestartEvent } from "./ship-config.ts";
import { appendRestartEvent, shipAttempt } from "./ship-restart.ts";
import { FleetError } from "./stage-config.ts";

export const LOGIN_WAIT_MS = 5 * 60_000;

const KEPT_BUILDS = 50;

const Tables = Schema.NonEmptyArray(
  Schema.String.check(Schema.isPattern(/^[a-z_]{1,64}$/u))
);

const BEFORE_STATEMENTS = ["tokens"] as const;

const Commit = Schema.NonEmptyString;

const Build = Schema.Struct({
  commit: Commit,
  confirmedAt: Schema.optionalKey(Schema.Finite),
  tables: Tables,
});

export type LoginBuild = typeof Build.Type;

type Statement = Pick<LoginBuild, "commit" | "tables">;

const RecordJson = Schema.fromJsonString(
  Schema.Struct({ builds: Schema.Array(Build) })
);

const VersionAnswer = Schema.Struct({
  commit: Commit,
  loginTables: Schema.optionalKey(Tables),
});

export type LoginVerdict =
  | { readonly kind: "go" }
  | { readonly kind: "refuse"; readonly blockers: readonly LoginBuild[] }
  | {
      readonly kind: "wait";
      readonly blockers: readonly LoginBuild[];
      readonly until: number;
    };

const same = (left: Statement, right: Statement) =>
  left.commit === right.commit &&
  left.tables.length === right.tables.length &&
  left.tables.every((table) => right.tables.includes(table));

const shareTable = (left: Statement, right: Statement) =>
  left.tables.some((table) => right.tables.includes(table));

const confirmed = (build: LoginBuild) => build.confirmedAt !== undefined;

const endOf = (builds: readonly LoginBuild[], index: number) =>
  builds.slice(index + 1).find(confirmed)?.confirmedAt;

export const settleBuilds = (
  known: readonly LoginBuild[],
  running: Statement | undefined,
  now: number
): readonly LoginBuild[] => {
  const builds = known.map((build) =>
    build.confirmedAt === undefined || build.confirmedAt <= now
      ? build
      : { ...build, confirmedAt: now }
  );

  if (running === undefined) {
    return builds;
  }

  const serving: LoginBuild = {
    commit: running.commit,
    confirmedAt: now,
    tables: running.tables,
  };

  const last = builds.findLastIndex(confirmed);

  const justEnded = builds.some(
    (build, at) =>
      at < last &&
      same(build, running) &&
      (endOf(builds, at) ?? now) + LOGIN_WAIT_MS > now
  );

  if (justEnded) {
    return builds;
  }

  const index = builds.findIndex(
    (build, at) => at >= last && same(build, running)
  );

  if (index === -1) {
    const unseen =
      running.tables.length === 1
        ? []
        : running.tables.map((table): LoginBuild => ({
            commit: "unknown",
            confirmedAt: now,
            tables: [table],
          }));

    return builds.toSpliced(last + 1, 0, ...unseen, serving);
  }

  return index === last ? builds : builds.with(index, serving);
};

export const loginVerdict = (
  builds: readonly LoginBuild[],
  target: Statement,
  now: number
): LoginVerdict => {
  const conflicts = builds.flatMap((build, index) =>
    shareTable(build, target) ? [] : [{ build, end: endOf(builds, index) }]
  );

  const live = conflicts.filter(({ end }) => end === undefined);

  if (live.length > 0) {
    return { blockers: live.map(({ build }) => build), kind: "refuse" };
  }

  const recent = conflicts.flatMap(({ build, end }) => {
    const until = Math.min(end ?? now, now) + LOGIN_WAIT_MS;

    return until > now ? [{ build, until }] : [];
  });

  return recent.length === 0
    ? { kind: "go" }
    : {
        blockers: recent.map(({ build }) => build),
        kind: "wait",
        until: Math.max(...recent.map(({ until }) => until)),
      };
};

export const publishing = (
  builds: readonly LoginBuild[],
  target: Statement
): readonly LoginBuild[] => {
  const last = builds.at(-1);

  if (last !== undefined && !confirmed(last) && same(last, target)) {
    return builds;
  }

  return [...builds, { commit: target.commit, tables: target.tables }].filter(
    (_, index, all) =>
      index >= all.length - KEPT_BUILDS || endOf(all, index) === undefined
  );
};

export const confirmPublished = (
  builds: readonly LoginBuild[],
  target: Statement,
  now: number
): readonly LoginBuild[] => {
  const live: LoginBuild = {
    commit: target.commit,
    confirmedAt: now,
    tables: target.tables,
  };

  const last = builds.findLastIndex(confirmed);

  const own = builds.findLastIndex(
    (build) => !confirmed(build) && same(build, target)
  );

  return own > last
    ? builds.with(own, live)
    : builds.toSpliced(last + 1, 0, live);
};

const named = ({ commit, tables }: Statement) =>
  `${commit.slice(0, 12)} (${tables.join(" and ")})`;

const RISK =
  "They keep used logins in different tables, so a used login could work a second time for about a minute.";

export const orderText = (
  verdict: Exclude<LoginVerdict, { readonly kind: "go" }>,
  builds: readonly LoginBuild[],
  target: Statement,
  overrideFile: string
) => {
  const blockers = [...new Set(verdict.blockers.map(named))].join(", ");

  if (verdict.kind === "wait") {
    return `Login order: ${named(target)} waits until ${DateTime.formatIso(DateTime.makeUnsafe(verdict.until))}. ${blockers} ran less than 5 minutes ago. ${RISK} Next: deploy it again after that time; the ship service does so by itself.`;
  }

  const needed = [
    ...new Set([
      ...verdict.blockers.flatMap(({ tables }) => [...tables]),
      ...target.tables,
    ]),
  ];

  const bridge = builds.findLast(({ tables }) =>
    needed.every((table) => tables.includes(table))
  );

  const step =
    bridge === undefined
      ? `ship a build that writes ${needed.join(" and ")}`
      : `git revert --no-edit ${bridge.commit.slice(0, 12)}..origin/main, land and ship that`;

  return `Login order: ${named(target)} refused, because ${blockers} may still be running. ${RISK} Next: ${step}, then deploy this one 5 minutes after it is live. To go ahead anyway, write the full commit into ${overrideFile} in the state directory and deploy again.`;
};

export const askRunning = (origin: string) =>
  Effect.gen(function* askVersion() {
    const response = yield* (yield* HttpClient.HttpClient).get(
      `${origin}/.well-known/rat-king/version`
    );

    const answer = yield* HttpClientResponse.schemaBodyJson(VersionAnswer)(
      yield* HttpClientResponse.filterStatusOk(response)
    );

    return {
      commit: answer.commit,
      tables: answer.loginTables ?? BEFORE_STATEMENTS,
    };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.retry({ times: 2 }),
    Effect.option
  );

const FILE = "login-order.json";

const OVERRIDE = "login-order-override";

export interface CheckedOrder {
  readonly builds: readonly LoginBuild[];
  readonly directory: string;
  readonly saved: string;
  readonly target: Statement;
}

const recordText = Effect.fn("LoginOrder.text")(function* recordText(
  directory: string
) {
  return yield* (yield* FileSystem.FileSystem).readFileString(
    `${directory}/${FILE}`
  );
});

const readRecord = Effect.fn("LoginOrder.read")(function* readRecord(
  directory: string
) {
  const text = yield* recordText(directory);

  return (yield* Schema.decodeEffect(RecordJson)(text)).builds;
});

const writeRecord = Effect.fn("LoginOrder.write")(function* writeRecord(
  directory: string,
  builds: readonly LoginBuild[]
) {
  const fs = yield* FileSystem.FileSystem;
  const next = `${directory}/${FILE}.next`;
  const text = yield* Schema.encodeEffect(RecordJson)({ builds });

  yield* fs.writeFileString(next, text, { mode: 0o600 });
  yield* fs.rename(next, `${directory}/${FILE}`);

  return text;
});

const overridden = Effect.fn("LoginOrder.overridden")(function* overridden(
  directory: string,
  commit: string
) {
  const text = yield* (yield* FileSystem.FileSystem)
    .readFileString(`${directory}/${OVERRIDE}`)
    .pipe(Effect.orElseSucceed(() => ""));

  return text.trim() === commit;
});

const report = Effect.fn("LoginOrder.report")(function* report(
  event: Omit<typeof RestartEvent.Type, "durationSeconds" | "restarted">
) {
  const attempt = yield* shipAttempt;

  if (Option.isSome(attempt)) {
    yield* appendRestartEvent(attempt.value, {
      ...event,
      durationSeconds: 0,
      restarted: false,
    });
  }
});

const judge = Effect.fn("LoginOrder.judge")(function* judge(
  directory: string,
  known: readonly LoginBuild[],
  running: Statement | undefined,
  target: Statement
) {
  const now = yield* Clock.currentTimeMillis;
  const builds = settleBuilds(known, running, now);

  if (builds.length === 0) {
    yield* Effect.logWarning(
      "LOGIN_ORDER_UNCHECKED",
      "No record of earlier builds and no answer from the mailbox; the order of login tables was not checked."
    );
  }

  const saved = yield* writeRecord(directory, builds).pipe(
    Effect.tapError(({ _tag }) =>
      Effect.logWarning("LOGIN_ORDER_RECORD_NOT_SAVED", _tag)
    ),
    Effect.orElseSucceed(() => "")
  );

  const checked: CheckedOrder = { builds, directory, saved, target };

  const verdict = loginVerdict(builds, target, now);

  if (verdict.kind === "go") {
    return checked;
  }

  const reason = orderText(verdict, builds, target, OVERRIDE);

  if (yield* overridden(directory, target.commit)) {
    yield* Effect.logWarning("LOGIN_ORDER_OVERRIDDEN", reason);
    yield* report({ override: reason, phase: "completed" });

    return checked;
  }

  if (verdict.kind === "wait") {
    yield* report({
      phase: "deferred",
      reason,
      retryAt: verdict.until / 1000,
    });
  }

  return yield* new FleetError({ reason });
});

export const checkLoginOrder = Effect.fn("LoginOrder.check")(
  function* checkLoginOrder<R>(
    directory: string,
    running: Effect.Effect<Option.Option<Statement>, never, R>,
    target: Statement
  ) {
    const answer = yield* running;

    const known = yield* readRecord(directory).pipe(
      Effect.tapError(({ _tag }) =>
        Effect.logWarning("LOGIN_ORDER_NO_RECORD", _tag)
      ),
      Effect.orElseSucceed(() => [])
    );

    return yield* judge(
      directory,
      known,
      Option.getOrUndefined(answer),
      target
    );
  }
);

const judgeIfChanged = Effect.fn("LoginOrder.judgeIfChanged")(
  function* judgeIfChanged(checked: CheckedOrder) {
    const { builds, directory, saved, target } = checked;

    const text = yield* recordText(directory).pipe(
      Effect.orElseSucceed(() => saved)
    );

    if (text === saved) {
      return checked;
    }

    const known = yield* readRecord(directory).pipe(
      Effect.orElseSucceed(() => builds)
    );

    return yield* judge(directory, known, undefined, target);
  }
);

export const publishInOrder = Effect.fn("LoginOrder.publish")(
  function* publishInOrder<A, E, R>(
    checked: CheckedOrder,
    deployment: Effect.Effect<A, E, R>
  ) {
    const {
      builds: earlier,
      directory,
      target,
    } = yield* judgeIfChanged(checked);

    const builds = publishing(earlier, target);

    yield* writeRecord(directory, builds);
    const result = yield* deployment;

    yield* (yield* FileSystem.FileSystem)
      .remove(`${directory}/${OVERRIDE}`, { force: true })
      .pipe(
        Effect.tapError(({ _tag }) =>
          Effect.logWarning("LOGIN_ORDER_OVERRIDE_KEPT", _tag)
        ),
        Effect.ignore
      );

    const current = yield* readRecord(directory).pipe(
      Effect.orElseSucceed(() => builds)
    );

    yield* writeRecord(
      directory,
      confirmPublished(current, target, yield* Clock.currentTimeMillis)
    ).pipe(
      Effect.tapError(({ _tag }) =>
        Effect.logWarning("LOGIN_ORDER_NOT_CONFIRMED", _tag)
      ),
      Effect.ignore
    );

    return result;
  }
);
