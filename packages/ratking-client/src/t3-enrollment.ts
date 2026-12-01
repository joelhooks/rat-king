import {
  Config,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Random,
  Result,
  Schema,
} from "effect";

import { reasonOf } from "./errors.ts";
import type { ForkParent } from "./fork.ts";
import { ensureIdentity } from "./identity.ts";
import { withLock } from "./lock.ts";
import { AgentName } from "./name.ts";
import { locateIdentitySecret } from "./secrets.ts";
import { projectionFile, readProjection, t3Base } from "./t3-projection.ts";

export class T3EnrollmentError extends Schema.TaggedError<T3EnrollmentError>()(
  "T3EnrollmentError",
  { reason: Schema.String }
) {}

export const ThreadId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,239}$/u)
);

export const Enrollment = Schema.Struct({
  desk: Schema.optionalKey(AgentName),
  enrolledAt: Schema.NonEmptyString,
  lane: Schema.NonEmptyString,
  name: AgentName.check(Schema.isPattern(/\//u)),
  project: Schema.NonEmptyString,
  row: Schema.NonEmptyString,
});

export type EnrollmentValue = typeof Enrollment.Type;

const EnrollmentJson = Schema.fromJsonString(Enrollment);

const MusterRow = Schema.Struct({
  name: Schema.String,
  role: Schema.optionalKey(Schema.NullOr(Schema.String)),
  side: Schema.optionalKey(Schema.Unknown),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

type MusterRowValue = typeof MusterRow.Type;

const MusterProject = Schema.fromJsonString(
  Schema.Struct({
    agents: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    slug: Schema.String,
  })
);

export const T3_LANE = "t3";

export const T3_RELAY_RENDER = "ratking:t3-relay";

const fail = (reason: string) => new T3EnrollmentError({ reason });

const privateMode = (mode: number) => mode % 0o100 === 0;

const modeText = (mode: number) => `0${(mode % 0o1000).toString(8)}`;

export const threadRow = (thread: string) => {
  const hex =
    /^(?:mcp:(?:launch:)?)?(?<head>[0-9a-fA-F]{8})[a-zA-Z0-9_-]*$/u.exec(
      thread.trim()
    )?.groups?.head;

  return hex === undefined
    ? Option.none<string>()
    : Option.some(`t3-${hex.toLowerCase()}`);
};

const rowOf = (name: string) => name.slice(name.lastIndexOf("/") + 1);

export const isThreadName = (name: string) =>
  /^t3-(?:[0-9a-f]{8}|[0-9a-f]{12})$/u.test(rowOf(name));

export const projectSlug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");

const onSide = (row: MusterRowValue) =>
  row.side !== undefined && row.side !== null && row.side !== "";

export const deskOf = (slug: string, agents: readonly unknown[]) => {
  const preferred = `${slug}-desk`;

  const desks = agents
    .flatMap((row) =>
      Option.toArray(Schema.decodeUnknownOption(MusterRow)(row))
    )
    .filter((row) => row.role === "desk" && !onSide(row))
    .toSorted(
      (left, right) =>
        Number(right.name === preferred) - Number(left.name === preferred) ||
        Number(left.state === "closed") - Number(right.state === "closed") ||
        (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "")
    );

  return Option.fromNullishOr(desks[0]).pipe(
    Option.map((row) => `${slug}/${row.name}`),
    Option.filter(Schema.is(AgentName))
  );
};

export const seatsFolder = Effect.gen(function* seatsFolder() {
  const home = yield* Config.String("HOME");
  const path = yield* Path.Path;

  return path.join(home, ".local/state/rats-nest/t3-seats");
});

const present = (file: string) =>
  Effect.gen(function* lstatPresent() {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.lstat(file).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    );
  });

const commonRoot = Effect.fn("T3.commonRoot")(function* commonRoot(
  marker: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fs.stat(marker);

  if (info.type === "Directory") {
    return path.dirname(marker);
  }

  const pointer = /^gitdir:\s*(?<target>.+)$/mu.exec(
    yield* fs.readFileString(marker)
  )?.groups?.target;

  if (pointer === undefined) {
    return yield* fail(`${marker} is not a git directory or gitdir pointer`);
  }

  const gitdir = path.resolve(path.dirname(marker), pointer.trim());
  const commondir = path.join(gitdir, "commondir");

  if (!(yield* present(commondir))) {
    return path.dirname(marker);
  }

  const common = path.resolve(
    gitdir,
    (yield* fs.readFileString(commondir)).trim()
  );

  return path.dirname(common);
});

export const repoRoot = Effect.fn("T3.repoRoot")(function* repoRoot(
  cwd: string
) {
  const path = yield* Path.Path;
  const home = path.resolve(yield* Config.String("HOME"));

  let current = path.resolve(cwd);

  for (;;) {
    const marker = path.join(current, ".git");

    if (yield* present(marker)) {
      const root = yield* commonRoot(marker);

      if (path.resolve(root) === home) {
        return yield* fail(
          `${cwd} resolves to a git repo rooted at $HOME; run ratking from the thread's project checkout`
        );
      }

      return root;
    }

    const parent = path.dirname(current);

    if (parent === current) {
      return yield* fail(
        `${cwd} is not inside a git repo; run ratking from the thread's project checkout`
      );
    }

    current = parent;
  }
});

export const projectOf = Effect.fn("T3.projectOf")(function* projectOf(
  cwd: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repoRoot(cwd);

  const muster = yield* fs
    .readFileString(path.join(root, ".brain/data/muster/project.json"))
    .pipe(Effect.flatMap(Schema.decodeEffect(MusterProject)), Effect.option);

  const slug = projectSlug(
    Option.match(muster, {
      onNone: () => path.basename(root),
      onSome: (project) => project.slug,
    })
  );

  const desk = muster.pipe(
    Option.flatMap((project) => deskOf(slug, project.agents ?? []))
  );

  return { desk, slug };
});

const inspectRecord = Effect.fn("T3.inspectRecord")(
  function* inspectRecord(file: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.lstat(path.dirname(file));
    const record = yield* fs.lstat(file);

    if (folder.type !== "Directory" || !privateMode(folder.mode)) {
      return yield* fail(
        `${path.dirname(file)} is not a private directory (mode ${modeText(folder.mode)}); fix: chmod 700 ${path.dirname(file)}`
      );
    }

    if (record.type !== "File" || !privateMode(record.mode)) {
      return yield* fail(
        `${file} is not a private regular file (mode ${modeText(record.mode)}); fix: chmod 600 ${file}`
      );
    }

    return yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeEffect(EnrollmentJson)),
      Effect.mapError((failure) =>
        fail(
          `${file} is not a valid seat record (mode ${modeText(record.mode)}): ${reasonOf(failure)}; fix: restore it with t3-seat or move it aside`
        )
      )
    );
  },
  Effect.mapError((failure) =>
    Schema.is(T3EnrollmentError)(failure)
      ? failure
      : fail(`${reasonOf(failure)}: ${failure.message}`)
  )
);

const readRecord = (file: string) =>
  inspectRecord(file).pipe(
    Effect.option,
    Effect.orElseSucceed(() => Option.none<EnrollmentValue>())
  );

export const enrolledRecord = Effect.fn("T3.enrolledRecord")(
  function* enrolledRecord(raw: string) {
    const thread = raw.trim();

    if (!Schema.is(ThreadId)(thread)) {
      return Option.none<EnrollmentValue>();
    }

    const path = yield* Path.Path;
    const folder = yield* seatsFolder;

    return yield* readRecord(path.join(folder, `${thread}.json`));
  },
  Effect.orElseSucceed(() => Option.none<EnrollmentValue>())
);

export const enrolledName = (thread: string) =>
  enrolledRecord(thread).pipe(Effect.map(Option.map((record) => record.name)));

interface Seat {
  readonly file: string;
  readonly thread: string;
  readonly record: Option.Option<EnrollmentValue>;
  readonly problem: string;
}

const seatsIn = Effect.fn("T3.seatsIn")(function* seatsIn(folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!(yield* present(folder))) {
    return [];
  }

  const files = yield* fs
    .readDirectory(folder)
    .pipe(
      Effect.mapError((failure) =>
        fail(`${folder} could not be listed: ${failure.message}`)
      )
    );

  const seats: Seat[] = [];

  for (const entry of files.filter(
    (name) => name.endsWith(".json") && !name.startsWith(".")
  )) {
    const file = path.join(folder, entry);
    const inspected = yield* inspectRecord(file).pipe(Effect.result);

    seats.push({
      file,
      problem: Result.isFailure(inspected) ? inspected.failure.reason : "",
      record: Result.isSuccess(inspected)
        ? Option.some(inspected.success)
        : Option.none(),
      thread: entry.slice(0, -5),
    });
  }

  return seats;
});

export const activeSeats = seatsFolder.pipe(Effect.flatMap(seatsIn));

export type Standing = Data.TaggedEnum<{
  Active: { readonly record: EnrollmentValue; readonly thread: string };
  Gone: { readonly record: EnrollmentValue; readonly thread: string };
  Unknown: { readonly name: string };
}>;

export const Standings = Data.taggedEnum<Standing>();

const holds = (name: string) => (seat: Seat) =>
  Option.exists(seat.record, (record) => record.name === name);

const mightHold = (name: string) => (seat: Seat) => {
  const row = rowOf(name);

  const councilSuffix = seat.thread
    .replaceAll("-", "")
    .slice(-12)
    .toLowerCase();

  return (
    Option.isNone(seat.record) &&
    (Option.contains(threadRow(seat.thread), row) ||
      row === `t3-${councilSuffix}`)
  );
};

export const standingOf = Effect.fn("T3.standingOf")(function* standingOf(
  name: string
) {
  const path = yield* Path.Path;
  const folder = yield* seatsFolder;
  const active = yield* seatsIn(folder);

  const retired = [
    ...(yield* seatsIn(path.join(folder, "retired"))),
    ...(yield* seatsIn(path.join(folder, "retired", "relay"))),
  ];

  const unreadable = [...active, ...retired].find(mightHold(name));

  if (unreadable !== undefined) {
    return yield* fail(
      `T3 standing for ${name} is unreadable: ${unreadable.file}: ${unreadable.problem}`
    );
  }

  const live = active.find(holds(name));

  if (live !== undefined) {
    return Standings.Active({
      record: Option.getOrThrow(live.record),
      thread: live.thread,
    });
  }

  const gone = retired.find(holds(name));

  if (gone !== undefined) {
    return Standings.Gone({
      record: Option.getOrThrow(gone.record),
      thread: gone.thread,
    });
  }

  return Standings.Unknown({ name });
});

const MINTING_WINDOW_MILLIS = 120_000;

export const stillMinting = (standing: Standing, now: number) => {
  if (!Predicate.isTagged(standing, "Active")) {
    return false;
  }

  const age = now - Date.parse(standing.record.enrolledAt);

  return age >= 0 && age < MINTING_WINDOW_MILLIS;
};

export const deskOnRecord = (standing: Standing) =>
  Standings.$match(standing, {
    Active: (found) => Option.fromNullishOr(found.record.desk),
    Gone: (found) => Option.fromNullishOr(found.record.desk),
    Unknown: () => Option.none<string>(),
  });

const deskClause = (standing: Standing) =>
  Option.match(deskOnRecord(standing), {
    onNone: () => "no desk is on record",
    onSome: (desk) => `its desk is ${desk}`,
  });

export const undeliverableReason = (name: string, standing: Standing) =>
  Standings.$match(standing, {
    Active: (found) =>
      `T3Undeliverable: ${name} is enrolled for T3 thread ${found.thread} but was never minted, so nothing reads its mail; ${deskClause(standing)}`,
    Gone: (gone) =>
      `T3Undeliverable: ${name} belongs to T3 thread ${gone.thread}, which is gone (its enrollment is retired); ${deskClause(standing)}`,
    Unknown: () =>
      `T3Undeliverable: ${name} has never had a T3 enrollment or a reader; ${deskClause(standing)}`,
  });

const privateFolder = Effect.fn("T3.privateFolder")(function* privateFolder(
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* present(folder))) {
    yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
    yield* fs.chmod(folder, 0o700);
  }

  const info = yield* fs.lstat(folder);

  if (info.type !== "Directory" || !privateMode(info.mode)) {
    return yield* fail(
      `${folder} must be a private 0700 directory; T3 enrollment not written`
    );
  }

  return folder;
});

export const markThreadGone = Effect.fn("T3.markThreadGone")(
  function* markThreadGone(thread: string, row: string) {
    if (!Schema.is(ThreadId)(thread) || !isThreadName(row)) {
      return yield* fail("Invalid T3 thread id or row");
    }

    const fs = yield* FileSystem.FileSystem;

    const path = yield* Path.Path;

    const folder = yield* seatsFolder;

    const retired = yield* privateFolder(path.join(folder, "retired"));

    const relay = yield* privateFolder(path.join(retired, "relay"));

    const target = path.join(relay, `${thread}.json`);

    return yield* withLock(
      path.join(folder, ".locks"),
      `enrol-${row}`,
      Effect.gen(function* retire() {
        if (
          (yield* present(target)) ||
          (yield* present(path.join(retired, `${thread}.json`)))
        ) {
          return yield* fail(
            "T3 retirement already exists; inspect the enrollment before retrying"
          );
        }

        return yield* fs.rename(path.join(folder, `${thread}.json`), target);
      })
    );
  }
);

export const deriveRecord = Effect.fn("T3.deriveRecord")(
  function* deriveRecord(raw: string, cwd: string) {
    const thread = raw.trim();
    const invalid = `${raw} is not a valid T3 thread id`;

    if (!Schema.is(ThreadId)(thread)) {
      return yield* fail(invalid);
    }

    const existing = yield* enrolledRecord(thread);

    if (Option.isSome(existing)) {
      return { enrolled: true, record: existing.value, thread };
    }

    const path = yield* Path.Path;

    const folder = yield* seatsFolder;

    const retired = yield* readRecord(
      path.join(folder, "retired", "relay", `${thread}.json`)
    );

    if (Option.isSome(retired)) {
      return { enrolled: false, record: retired.value, thread };
    }

    const row = threadRow(thread);

    if (Option.isNone(row)) {
      return yield* fail(
        `T3 thread ${thread}: expected an ID starting with 8 hex digits, optionally after mcp: or mcp:launch:; no name derived`
      );
    }

    const project = yield* projectOf(cwd);
    const name = `${project.slug}/${row.value}`;

    const unnamed = `${name} is not a valid Rat King name; run from the thread's project checkout`;

    if (!Schema.is(AgentName)(name)) {
      return yield* fail(unnamed);
    }

    const record: EnrollmentValue = {
      ...Option.match(project.desk, {
        onNone: () => ({}),
        onSome: (desk) => ({ desk }),
      }),
      enrolledAt: DateTime.formatIso(yield* DateTime.now),
      lane: T3_LANE,
      name,
      project: project.slug,
      row: row.value,
    };

    return { enrolled: false, record, thread };
  },
  Effect.mapError((failure) =>
    Schema.is(T3EnrollmentError)(failure)
      ? failure
      : fail(`T3 enrollment failed: ${failure.message}`)
  )
);

const claim = Effect.fn("T3.claim")(function* claim(
  thread: string,
  record: EnrollmentValue
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* seatsFolder;
  const file = path.join(folder, `${thread}.json`);
  const again = yield* enrolledRecord(thread);

  if (Option.isSome(again)) {
    return again.value;
  }

  if (yield* present(path.join(folder, "retired", `${thread}.json`))) {
    return yield* fail(
      `T3 thread ${thread} is retired; a retired thread is never re-enrolled`
    );
  }

  if (yield* present(file)) {
    return yield* fail(
      `${file} exists but is not a valid private enrollment; inspect it before retrying`
    );
  }

  const standing = yield* standingOf(record.name);

  const relayRetired = path.join(folder, "retired", "relay", `${thread}.json`);

  if (yield* present(relayRetired)) {
    const prior = yield* inspectRecord(relayRetired);

    if (
      !Predicate.isTagged(standing, "Gone") ||
      standing.thread !== thread ||
      prior.name !== record.name
    ) {
      return yield* fail(
        `T3 thread ${thread} cannot restore its enrollment; inspect the seat records`
      );
    }

    const base = yield* t3Base;

    const current = yield* readProjection(projectionFile(base), thread);

    if (
      current === undefined ||
      current.archived_at !== null ||
      current.deleted_at !== null
    ) {
      return yield* fail(
        `T3 thread ${thread} is retired; no live T3 projection row confirms it can return`
      );
    }

    yield* fs.rename(relayRetired, file);

    return prior;
  }

  if (Predicate.isTagged(standing, "Gone")) {
    return yield* fail(
      `${record.name} is taken: a retired thread held this name; not reusing it`
    );
  }

  if (Predicate.isTagged(standing, "Active")) {
    return yield* fail(
      `${record.name} already belongs to another T3 thread; not sharing a name`
    );
  }

  const suffix = yield* Random.nextIntBetween(0, Number.MAX_SAFE_INTEGER);

  const temp = `${file}.${suffix.toString(36)}.tmp`;

  yield* fs.writeFileString(
    temp,
    yield* Schema.encodeEffect(EnrollmentJson)(record),
    { flag: "wx", mode: 0o600 }
  );
  yield* fs.chmod(temp, 0o600);
  yield* fs.rename(temp, file);

  return record;
});

const enrolLocked = <A, E, R>(
  raw: string,
  cwd: string,
  then: (record: EnrollmentValue) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* lockedEnrolment() {
    const derived = yield* deriveRecord(raw, cwd);
    const path = yield* Path.Path;
    const folder = yield* privateFolder(yield* seatsFolder);

    return yield* withLock(
      path.join(folder, ".locks"),
      `enrol-${derived.record.row}`,
      Effect.gen(function* underLock() {
        const record = derived.enrolled
          ? derived.record
          : yield* claim(derived.thread, derived.record);

        return yield* then(record);
      })
    );
  });

const enrolmentFailure = (failure: { readonly _tag: string }) =>
  Schema.is(T3EnrollmentError)(failure)
    ? failure
    : fail(`T3 enrollment failed: ${reasonOf(failure)}`);

export const enrolThread = Effect.fn("T3.enrolThread")(function* enrolThread(
  raw: string,
  cwd: string
) {
  const derived = yield* deriveRecord(raw, cwd);

  if (derived.enrolled) {
    return derived.record;
  }

  return yield* enrolLocked(raw, cwd, Effect.succeed);
}, Effect.mapError(enrolmentFailure));

export interface MintOptions {
  readonly parent?: typeof ForkParent.Type | undefined;
  readonly requireExisting?: boolean | undefined;
}

export const enrolAndMint = Effect.fn("T3.enrolAndMint")(function* enrolAndMint(
  thread: string,
  cwd: string,
  options?: MintOptions
) {
  const mint = (record: EnrollmentValue) =>
    ensureIdentity(record.name, options?.parent, options?.requireExisting).pipe(
      Effect.mapError((failure) =>
        fail(`Could not mint ${record.name}: ${failure.reason}`)
      ),
      Effect.map((identity) => ({ identity, record }))
    );

  const derived = yield* deriveRecord(thread, cwd);

  const held =
    derived.enrolled && (yield* locateIdentitySecret(derived.record.name)).held;

  return held
    ? yield* mint(derived.record)
    : yield* enrolLocked(thread, cwd, mint);
}, Effect.mapError(enrolmentFailure));
