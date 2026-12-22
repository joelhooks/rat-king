import { Schema } from "effect";

import { later } from "./holds.ts";

const Entry = Schema.NullOr(
  Schema.Struct({
    isDirectory: Schema.optional(Schema.Boolean),
    name: Schema.String,
  })
);

const Notice = Schema.Struct({
  directory: Schema.String,
  eventNotification: Schema.Struct({
    newEntry: Schema.optional(Entry),
    newParentPath: Schema.optional(Schema.String),
    oldEntry: Schema.optional(Entry),
  }),
  tsNs: Schema.String.check(Schema.isPattern(/^\d{16,20}$/u)),
});

const pathPattern =
  /^\/buckets\/faux-cells\/cells\/(?<scope>.+)\/ltx\/(?<level>[^/]+)\/0000$/su;

const epochName = /^e(?<epoch>0|[1-9]\d{0,19})$/u;

const filename = /^(?<lo>[0-9a-f]{16})-(?<hi>[0-9a-f]{16})\.ltx$/u;

const time = /(?<field>"tsNs"\s*:\s*)(?<stamp>\d+)(?=[,}\s])/u;

export const joinEvent = (
  held: string,
  line: string
): readonly [string, readonly string[]] => {
  if (held === "") {
    const text = line.trim();

    if (text === "" || text === "{") {
      return [text, []];
    }

    return ["", [text]];
  }

  const text = `${held}\n${line}`;

  return line.trimEnd() === "}" ? ["", [text]] : [text, []];
};

const locate = (folder: string, entry: typeof Entry.Type | undefined) => {
  const [, scope, level] = pathPattern.exec(folder) ?? [];

  if (
    scope === undefined ||
    level === undefined ||
    entry === undefined ||
    entry === null ||
    entry.isDirectory === true
  ) {
    return {};
  }

  const [, lo, hi] = filename.exec(entry.name) ?? [];
  const [, epoch] = epochName.exec(level) ?? [];

  return epoch === undefined ||
    BigInt(epoch) >= 2n ** 64n ||
    lo === undefined ||
    hi === undefined ||
    hi < lo
    ? { odd: scope }
    : { file: { epoch, hi, lo, name: entry.name, scope } };
};

export const eventCut = (line: string) => {
  const { directory, eventNotification, tsNs } = Schema.decodeSync(
    Schema.fromJsonString(Notice)
  )(line.replace(time, '$1"$2"'));

  const { newEntry, newParentPath = "", oldEntry } = eventNotification;
  const folder = newParentPath === "" ? directory : newParentPath;
  const { file, odd } = locate(folder, newEntry);
  const { file: gone } = locate(directory, oldEntry);

  const removal =
    gone === undefined || (folder === directory && file?.name === gone.name)
      ? undefined
      : { epoch: gone.epoch, removed: true as const, scope: gone.scope };

  const cut =
    file === undefined
      ? undefined
      : {
          ...file,
          removed: false as const,
          rewrite: oldEntry !== undefined && oldEntry !== null,
          watermark: `${BigInt(file.epoch).toString(16).padStart(16, "0")}:${file.hi}`,
        };

  return { cut, odd, removal, tsNs };
};

type Event = ReturnType<typeof eventCut>;

export type Cut = NonNullable<Event["cut"]>;

export type Change = Cut | NonNullable<Event["removal"]>;

interface Group {
  readonly cuts: Change[];
  odd: boolean;
  readonly sampled: number;
  watermark: string | null;
}

export const windowCuts = (lines: readonly string[]) => {
  const groups = new Map<string, Group>();
  let tsNs = "";

  const join = (scope: string) => {
    const group = groups.get(scope) ?? {
      cuts: [],
      odd: false,
      sampled: Number(BigInt(tsNs) / 1_000_000n),
      watermark: null,
    };

    groups.set(scope, group);

    return group;
  };

  for (const line of lines) {
    const { cut, odd, removal, ...event } = eventCut(line);
    ({ tsNs } = event);

    if (removal !== undefined) {
      join(removal.scope).cuts.push(removal);
    }

    if (odd !== undefined) {
      join(odd).odd = true;
    }

    if (cut !== undefined) {
      const group = join(cut.scope);
      group.cuts.push(cut);
      group.watermark = later(group.watermark, cut.watermark);
    }
  }

  if (tsNs === "") {
    throw new Error("Empty window");
  }

  return { groups, tsNs };
};
