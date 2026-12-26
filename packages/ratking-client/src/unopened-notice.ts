import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
} from "effect";

import { writePrivateJson } from "./directory.ts";
import { formatMailList } from "./mail-list.ts";
import { quarantineRecords } from "./quarantine.ts";
import type { QuarantineRecordValue } from "./quarantine.ts";

export const SILENT_LOOKUP_MS = 600_000;

export const NOTICE_ROWS = 3;

const NOTES = {
  damaged: "couldn't be opened",
  gone: "couldn't be opened before it left the mailbox",
  silent: "sender can't be looked up yet, still trying",
  unknown: "sender's signing key not found",
} as const;

export type Trouble = keyof typeof NOTES;

interface Row {
  readonly did: string;
  readonly due: number;
  readonly from: string;
  readonly id: string;
  readonly note: string;
  readonly seq: number;
}

export interface UnopenedLine {
  readonly text: string;
  readonly told: Effect.Effect<void>;
}

export interface UnopenedNotice {
  readonly forget: (record: QuarantineRecordValue) => void;
  readonly take: () => Option.Option<UnopenedLine>;
  readonly tell: (
    record: QuarantineRecordValue,
    trouble: Trouble
  ) => Effect.Effect<void>;
}

const toldJson = Schema.fromJsonString(Schema.Array(Schema.String));

const keyOf = ({ messageId, seq }: QuarantineRecordValue) =>
  `${seq}/${messageId}`;

export const unopenedNotice = Effect.fn("RatKing.unopenedNotice")(
  function* unopenedNotice(options: {
    readonly dir: string;
    readonly file: string;
    readonly nameOf: (did: string) => Effect.Effect<Option.Option<string>>;
  }) {
    const { dir, file, nameOf } = options;
    const clock = yield* Clock.Clock;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const writing = Semaphore.makeUnsafe(1);
    const rows = new Map<string, Row>();

    const saved = yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(toldJson)),
      Effect.orElseSucceed((): readonly string[] => [])
    );

    const offered = new Set(saved);
    let told: readonly string[] = saved;

    const remember = Effect.fn("RatKing.rememberUnopenedTold")(
      function* remember(keys: readonly string[]) {
        const kept = new Set((yield* quarantineRecords(dir)).map(keyOf));
        told = [...new Set([...told, ...keys])].filter((key) => kept.has(key));

        yield* writePrivateJson(
          file,
          yield* Schema.encodeEffect(toldJson)(told)
        );
      },
      (written) =>
        written.pipe(
          Effect.tapError(() =>
            Effect.logWarning(
              "Rat King could not note which unopened messages it told about"
            )
          ),
          Effect.ignore,
          (write) => writing.withPermit(write),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path)
        )
    );

    return {
      forget: (record) => {
        rows.delete(keyOf(record));
      },
      take: () => {
        const now = clock.currentTimeMillisUnsafe();

        const due = [...rows]
          .filter(([, row]) => row.due <= now)
          .toSorted(([, left], [, right]) => right.seq - left.seq);

        if (due.length === 0) {
          return Option.none();
        }

        for (const [key] of due) {
          rows.delete(key);
          offered.add(key);
        }

        return Option.some({
          text: formatMailList({
            entries: due
              .slice(0, NOTICE_ROWS)
              .map(([, { from, id, note }]) => ({ from, id, note })),
            heading:
              "📪 Mail for you that couldn't be opened. Nobody has checked that it came from the senders named here",
            more: `Only the newest ${NOTICE_ROWS} are listed.`,
            total: due.length,
          }),
          told: remember(due.map(([key]) => key)),
        });
      },
      tell: Effect.fn("RatKing.tellUnopened")(function* tell(record, trouble) {
        const key = keyOf(record);

        if (offered.has(key)) {
          return;
        }

        const did = record.lookupDid ?? record.senderDid;

        const known =
          trouble === "silent"
            ? [...rows.values()].find((row) => row.did === did)
            : undefined;

        const from =
          known?.from ?? Option.getOrElse(yield* nameOf(did), () => did);

        rows.set(key, {
          did,
          due:
            trouble === "silent" ? Date.parse(record.at) + SILENT_LOOKUP_MS : 0,
          from,
          id: record.messageId,
          note: NOTES[trouble],
          seq: record.seq,
        });
      }),
    } satisfies UnopenedNotice;
  }
);
