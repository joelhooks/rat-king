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
    oldEntry: Schema.optional(Schema.NullOr(Schema.Unknown)),
  }),
  tsNs: Schema.String.check(Schema.isPattern(/^\d{16,20}$/u)),
});

const pathPattern =
  /^\/buckets\/faux-cells\/cells\/(?<scope>[a-zA-Z0-9:_-]+)\/ltx\/e(?<epoch>\d+)\/0000$/u;

const filename = /^(?<lo>[0-9a-f]{16})-(?<hi>[0-9a-f]{16})\.ltx$/u;

const time = /(?<field>"tsNs"\s*:\s*)(?<stamp>\d+)(?=[,}\s])/u;

export const eventCut = (line: string) => {
  const { directory, eventNotification, tsNs } = Schema.decodeSync(
    Schema.fromJsonString(Event)
  )(line.replace(time, '$1"$2"'));

  const { newEntry, oldEntry } = eventNotification;
  const [, scope, epoch] = pathPattern.exec(directory) ?? [];

  if (
    scope === undefined ||
    epoch === undefined ||
    newEntry === undefined ||
    newEntry === null ||
    newEntry.isDirectory === true ||
    (oldEntry !== undefined && oldEntry !== null)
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
