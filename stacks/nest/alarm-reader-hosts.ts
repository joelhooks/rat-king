import { Clock, DateTime, Effect, FileSystem, Option, Schema } from "effect";

import { FleetError } from "./stage-config.ts";

export const READER_FILE_MAX_AGE_MS = 300_000;

const READER_FILE_AHEAD_MS = 60_000;

const READER_CLOCK_SLACK_MS = 600_000;

const READER_FILE_LIMIT = 16 * 1024 * 1024;

export const READER_HOST_DARK_MS = 86_400_000;

export const ReaderHosts = Schema.Record(
  Schema.String,
  Schema.Struct({ readAt: Schema.Finite, stuck: Schema.Array(Schema.String) })
);

export type ReaderHostsValue = typeof ReaderHosts.Type;

export const HostReads = Schema.Array(
  Schema.Struct({ host: Schema.String, read: Schema.Boolean })
);

interface ReaderAt {
  readonly host: string;
  readonly name: string;
}

export interface ReaderCheck {
  readonly stuck: readonly ReaderAt[];
  readonly unsure: readonly ReaderAt[];
}

interface ReaderFacts {
  readonly complete: boolean;
  readonly hosts?: typeof HostReads.Type;
}

export const readReaderFile = Effect.fn("Alarm.readReaderFile")(
  function* readReaderFile(path: string) {
    const fs = yield* FileSystem.FileSystem;
    const before = yield* fs.stat(path);
    const now = yield* Clock.currentTimeMillis;

    const written = Option.match(before.mtime, {
      onNone: () => Number.NaN,
      onSome: (at) => at.getTime(),
    });

    if (
      before.type !== "File" ||
      before.size > READER_FILE_LIMIT ||
      !(
        now - written <= READER_FILE_MAX_AGE_MS &&
        written - now <= READER_FILE_AHEAD_MS
      )
    ) {
      return yield* new FleetError({ reason: "Reader file is not current" });
    }

    const text = yield* fs.readFileString(path);

    return text.split("\n").filter((line) => line.length > 0);
  }
);

export const checkReaderClock = Effect.fn("Alarm.checkReaderClock")(
  function* checkReaderClock(stamp: number) {
    const now = yield* Clock.currentTimeMillis;

    if (Math.abs(now - stamp) > READER_CLOCK_SLACK_MS) {
      return yield* new FleetError({ reason: "Reader file is an old copy" });
    }

    return yield* Effect.void;
  }
);

export const hostReads = (
  sources: readonly { readonly host: string }[],
  read: readonly boolean[]
): typeof HostReads.Type =>
  [...new Set(sources.map(({ host }) => host))].map((host) => ({
    host,
    read: sources.every(
      (source, index) => source.host !== host || read[index] === true
    ),
  }));

const heldNames = (
  prior: ReaderHostsValue | undefined,
  { host, read }: (typeof HostReads.Type)[number],
  { unsure }: Pick<ReaderCheck, "unsure">
) =>
  (prior?.[host]?.stuck ?? []).filter(
    (name) =>
      !read || unsure.some((item) => item.host === host && item.name === name)
  );

export const trackReaderHosts = (
  prior: ReaderHostsValue | undefined,
  facts: ReaderFacts | null,
  check: ReaderCheck,
  now: number
): ReaderHostsValue | undefined =>
  facts?.hosts === undefined
    ? prior
    : Object.fromEntries(
        facts.hosts.map((item) => [
          item.host,
          {
            readAt: item.read ? now : (prior?.[item.host]?.readAt ?? now),
            stuck: [
              ...new Set([
                ...check.stuck
                  .filter(({ host }) => host === item.host)
                  .map(({ name }) => name),
                ...heldNames(prior, item, check),
              ]),
            ],
          },
        ])
      );

export const readersSettled = (
  prior: ReaderHostsValue | undefined,
  facts: ReaderFacts,
  check: Pick<ReaderCheck, "unsure">
) =>
  facts.hosts === undefined
    ? facts.complete
    : facts.hosts.some(({ read }) => read) &&
      facts.hosts.every((item) => heldNames(prior, item, check).length === 0);

export const hostUnread = (
  facts: ReaderFacts | null | undefined,
  host: string | undefined
) => {
  if (facts === null || facts === undefined) {
    return false;
  }

  return facts.hosts === undefined || host === undefined
    ? !facts.complete
    : facts.hosts.some((item) => item.host === host && !item.read);
};

export const darkReaderHosts = (
  hosts: ReaderHostsValue | undefined,
  now: number
) =>
  Object.entries(hosts ?? {})
    .filter(([, { readAt }]) => now - readAt >= READER_HOST_DARK_MS)
    .map(([host, { readAt }]) => ({ host, readAt }));

export const describeDarkHosts = (
  dark: ReturnType<typeof darkReaderHosts>
): readonly string[] =>
  dark.length === 0
    ? []
    : [
        `No reader file for a day or more: ${dark
          .map(
            ({ host, readAt }) =>
              `${host} (last read ${DateTime.formatIso(DateTime.makeUnsafe(readAt))})`
          )
          .join(", ")}`,
      ];
