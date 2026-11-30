// @effect-diagnostics globalDate:off -- Each log line is stamped with wall time at the write boundary.
import { Option, Schema } from "effect";

export type LogValue = string | number | boolean | null | readonly string[];

export interface CallLog {
  readonly event: (fields: Readonly<Record<string, LogValue>>) => void;
}

export const callLog = (write: (line: string) => void): CallLog => ({
  event: (fields) => {
    write(`${JSON.stringify({ at: new Date().toISOString(), ...fields })}\n`);
  },
});

const Identified = Schema.Struct({ id: Schema.String });

const IdBearing = Schema.Struct({
  acked: Schema.optionalKey(Schema.Array(Schema.String)),
  delivered: Schema.optionalKey(Identified),
  id: Schema.optionalKey(Schema.String),
  ids: Schema.optionalKey(Schema.Array(Schema.String)),
  message: Schema.optionalKey(Schema.Union([Identified, Schema.String])),
  messages: Schema.optionalKey(Schema.Array(Identified)),
  replyTo: Schema.optionalKey(Schema.String),
});

const idsOf = (carrier: typeof IdBearing.Type) => [
  ...(carrier.acked ?? []),
  ...(carrier.ids ?? []),
  ...(carrier.messages ?? []).map((item) => item.id),
  ...[
    carrier.delivered?.id,
    carrier.id,
    carrier.replyTo,
    Schema.is(Identified)(carrier.message) ? carrier.message.id : undefined,
  ].filter((id) => id !== undefined),
];

export const messageIds = (...values: readonly Schema.Json[]) => [
  ...new Set(
    values.flatMap((value) =>
      Option.match(Schema.decodeUnknownOption(IdBearing)(value), {
        onNone: () => [],
        onSome: idsOf,
      })
    )
  ),
];
