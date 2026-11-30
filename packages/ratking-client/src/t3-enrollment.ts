import {
  Config,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";

import { AgentName } from "./name.ts";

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
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const MusterProject = Schema.fromJsonString(
  Schema.Struct({
    agents: Schema.optionalKey(Schema.Array(MusterRow)),
    slug: Schema.String,
  })
);

export const T3_LANE = "t3";

const fail = (reason: string) => new T3EnrollmentError({ reason });

// oxlint-disable-next-line eslint/no-bitwise -- Check Unix group/other permission bits.
const privateMode = (mode: number) => (mode & 0o077) === 0;

export const threadRow = (thread: string) => {
  const hex = /^[0-9a-f]{8}/iu.exec(thread.replace(/^mcp:/u, ""));

  return hex === null
    ? Option.none<string>()
    : Option.some(`t3-${hex[0].toLowerCase()}`);
};

export const isThreadName = (name: string) =>
  name.slice(name.lastIndexOf("/") + 1).startsWith("t3-");

export const projectSlug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");

const deskOf = (slug: string, agents: readonly (typeof MusterRow.Type)[]) => {
  const desks = agents
    .filter((row) => row.role === "desk")
    .toSorted(
      (left, right) =>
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

const gitRoot = Effect.fn("T3.gitRoot")(function* gitRoot(cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let current = path.resolve(cwd);

  for (;;) {
    const found = yield* fs
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));

    if (found) {
      return Option.some(current);
    }

    const parent = path.dirname(current);

    if (parent === current) {
      return Option.none<string>();
    }

    current = parent;
  }
});

export const projectOf = Effect.fn("T3.projectOf")(function* projectOf(
  cwd: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const root = Option.getOrElse(yield* gitRoot(cwd), () => path.resolve(cwd));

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

const readRecord = Effect.fn("T3.readRecord")(
  function* readRecord(file: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.lstat(path.dirname(file));
    const record = yield* fs.lstat(file);

    if (
      folder.type !== "Directory" ||
      record.type !== "File" ||
      !privateMode(folder.mode) ||
      !privateMode(record.mode)
    ) {
      return Option.none<EnrollmentValue>();
    }

    return Option.some(
      yield* fs
        .readFileString(file)
        .pipe(Effect.flatMap(Schema.decodeEffect(EnrollmentJson)))
    );
  },
  Effect.orElseSucceed(() => Option.none<EnrollmentValue>())
);

const present = (file: string) =>
  Effect.gen(function* lstatPresent() {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.lstat(file).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    );
  });

export const enrolledRecord = Effect.fn("T3.enrolledRecord")(
  function* enrolledRecord(thread: string) {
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

const recordsIn = Effect.fn("T3.recordsIn")(function* recordsIn(
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const files = yield* fs
    .readDirectory(folder)
    .pipe(Effect.orElseSucceed((): readonly string[] => []));

  const found: { thread: string; record: EnrollmentValue }[] = [];

  for (const file of files.filter(
    (entry) => entry.endsWith(".json") && !entry.startsWith(".")
  )) {
    const record = yield* readRecord(path.join(folder, file));

    if (Option.isSome(record)) {
      found.push({ record: record.value, thread: file.slice(0, -5) });
    }
  }

  return found;
});

export type Standing = Data.TaggedEnum<{
  Active: { readonly record: EnrollmentValue };
  Gone: { readonly record: EnrollmentValue; readonly thread: string };
  Unknown: { readonly name: string };
}>;

export const Standings = Data.taggedEnum<Standing>();

export const standingOf = Effect.fn("T3.standingOf")(
  function* standingOf(name: string) {
    const path = yield* Path.Path;
    const folder = yield* seatsFolder;
    const active = yield* recordsIn(folder);
    const live = active.find((entry) => entry.record.name === name);

    if (live !== undefined) {
      return Standings.Active({ record: live.record });
    }

    const retired = yield* recordsIn(path.join(folder, "retired"));
    const gone = retired.find((entry) => entry.record.name === name);

    if (gone !== undefined) {
      return Standings.Gone({ record: gone.record, thread: gone.thread });
    }

    return Standings.Unknown({ name });
  },
  Effect.orElseSucceed(() => Standings.Unknown({ name: "" }))
);

export const undeliverableReason = (name: string, standing: Standing) =>
  Standings.$match(standing, {
    Active: () => `${name} has a live T3 enrollment`,
    Gone: (gone) =>
      `T3Undeliverable: ${name} belongs to T3 thread ${gone.thread}, which is gone (its enrollment is retired); its desk is ${gone.record.desk ?? "not on record"}`,
    Unknown: () =>
      `T3Undeliverable: ${name} has never had a T3 enrollment or a reader; its desk is not on record, so ask the ${name.split("/")[0] ?? name} project desk`,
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

export const enrolThread = Effect.fn("T3.enrolThread")(
  function* enrolThread(thread: string, cwd: string) {
    const invalid = `${thread} is not a valid T3 thread id`;

    if (!Schema.is(ThreadId)(thread)) {
      return yield* fail(invalid);
    }

    const existing = yield* enrolledRecord(thread);

    if (Option.isSome(existing)) {
      return existing.value;
    }

    const row = threadRow(thread);

    if (Option.isNone(row)) {
      return yield* fail(
        `T3 thread ${thread} does not start with 8 hex digits; no name derived`
      );
    }

    const project = yield* projectOf(cwd);
    const name = `${project.slug}/${row.value}`;

    const unnamed = `${name} is not a valid Rat King name; run from the thread's project checkout`;

    if (!Schema.is(AgentName)(name)) {
      return yield* fail(unnamed);
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* seatsFolder;
    const file = path.join(folder, `${thread}.json`);

    yield* privateFolder(folder);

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

    const standing = yield* standingOf(name);

    if (!Predicate.isTagged(standing, "Unknown")) {
      return yield* fail(
        `${name} already belongs to another T3 thread; not sharing a name`
      );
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

    const temp = `${file}.${process.pid}.tmp`;

    yield* fs.writeFileString(
      temp,
      yield* Schema.encodeEffect(EnrollmentJson)(record),
      { flag: "wx", mode: 0o600 }
    );
    yield* fs.chmod(temp, 0o600);
    yield* fs.rename(temp, file);

    return record;
  },
  Effect.mapError((failure) =>
    Schema.is(T3EnrollmentError)(failure)
      ? failure
      : fail(`T3 enrollment failed: ${failure.message}`)
  )
);
