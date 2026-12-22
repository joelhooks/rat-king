import { Schema } from "effect";

const Event = Schema.Struct({
  directory: Schema.String,
  eventNotification: Schema.Struct({
    newEntry: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          isDirectory: Schema.optional(Schema.Boolean),
          name: Schema.String,
        })
      )
    ),
    newParentPath: Schema.optional(Schema.String),
  }),
  tsNs: Schema.String.check(Schema.isPattern(/^\d{16,20}$/u)),
});

const pathPattern =
  /^\/buckets\/faux-cells\/cells\/(?<scope>[a-zA-Z0-9:_-]+)\/ltx\/e(?<epoch>\d+)\/0000$/u;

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

export const eventCut = (line: string) => {
  const { directory, eventNotification, tsNs } = Schema.decodeSync(
    Schema.fromJsonString(Event)
  )(line.replace(time, '$1"$2"'));

  const { newEntry, newParentPath = "" } = eventNotification;

  const [, scope, epoch] =
    pathPattern.exec(newParentPath === "" ? directory : newParentPath) ?? [];

  if (
    scope === undefined ||
    epoch === undefined ||
    newEntry === undefined ||
    newEntry === null ||
    newEntry.isDirectory === true
  ) {
    return { tsNs };
  }

  const [, lo, hi] = filename.exec(newEntry.name) ?? [];

  if (lo === undefined || hi === undefined || hi < lo) {
    throw new Error("Unrecognised level zero object");
  }

  return {
    cut: {
      epoch,
      hi,
      lo,
      name: newEntry.name,
      scope,
      watermark: `${BigInt(epoch).toString(16).padStart(16, "0")}:${hi}`,
    },
    tsNs,
  };
};

export type Cut = NonNullable<ReturnType<typeof eventCut>["cut"]>;

export const windowCuts = (lines: readonly string[]) => {
  const groups = new Map<
    string,
    { sampled: number; cuts: Cut[]; watermark: string }
  >();

  let tsNs = "";

  for (const line of lines) {
    const event = eventCut(line);
    ({ tsNs } = event);

    if (event.cut === undefined) {
      continue;
    }

    const { cut } = event;

    const group = groups.get(cut.scope) ?? {
      cuts: [],
      sampled: Number(BigInt(tsNs) / 1_000_000n),
      watermark: cut.watermark,
    };

    group.cuts.push(cut);

    if (cut.watermark > group.watermark) {
      group.watermark = cut.watermark;
    }

    groups.set(cut.scope, group);
  }

  if (tsNs === "") {
    throw new Error("Empty window");
  }

  return { groups, tsNs };
};
