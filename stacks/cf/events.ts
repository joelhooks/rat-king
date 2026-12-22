import { Schema } from "effect";

import { later } from "./holds.ts";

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
    oldEntry: Schema.optional(Schema.Unknown),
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

export const eventCut = (line: string) => {
  const { directory, eventNotification, tsNs } = Schema.decodeSync(
    Schema.fromJsonString(Event)
  )(line.replace(time, '$1"$2"'));

  const { newEntry, newParentPath = "", oldEntry } = eventNotification;

  const [, scope, level] =
    pathPattern.exec(newParentPath === "" ? directory : newParentPath) ?? [];

  if (
    scope === undefined ||
    level === undefined ||
    newEntry === undefined ||
    newEntry === null ||
    newEntry.isDirectory === true
  ) {
    return { tsNs };
  }

  const [, lo, hi] = filename.exec(newEntry.name) ?? [];

  const [, epoch] = epochName.exec(level) ?? [];

  if (
    epoch === undefined ||
    BigInt(epoch) >= 2n ** 64n ||
    lo === undefined ||
    hi === undefined ||
    hi < lo
  ) {
    return { odd: scope, tsNs };
  }

  return {
    cut: {
      epoch,
      hi,
      lo,
      name: newEntry.name,
      rewrite: oldEntry !== undefined && oldEntry !== null,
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
    { cuts: Cut[]; odd: boolean; sampled: number; watermark: string | null }
  >();

  let tsNs = "";

  for (const line of lines) {
    const event = eventCut(line);
    ({ tsNs } = event);

    const scope = event.cut?.scope ?? event.odd;

    if (scope === undefined) {
      continue;
    }

    const group = groups.get(scope) ?? {
      cuts: [],
      odd: false,
      sampled: Number(BigInt(tsNs) / 1_000_000n),
      watermark: null,
    };

    if (event.cut === undefined) {
      group.odd = true;
    } else {
      group.cuts.push(event.cut);
      group.watermark = later(group.watermark, event.cut.watermark);
    }

    groups.set(scope, group);
  }

  if (tsNs === "") {
    throw new Error("Empty window");
  }

  return { groups, tsNs };
};
