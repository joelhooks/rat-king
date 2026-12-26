import { Option, Schema } from "effect";

export const tables = {
  AGENT: [
    "agent_loop",
    "agent_loop_meta",
    "agent_usage",
    "agent_threads",
    "agent_notices",
    "agent_episodes",
    "durable_metadata",
    "record_ids",
    "conversations",
    "entries",
    "tasks",
    "submissions",
    "documents",
    "document_revisions",
    "durable_schema",
  ],
  AUTH_TOKENS: ["tokens", "tokens_by_expiry"],
  DESK: ["desk_items", "desk_delivered", "desk_metadata", "desk_replies"],
  ISSUER: [
    "hosts",
    "issuer_documents",
    "document_backfills",
    "document_backfill_skips",
    "names",
    "name_parents",
    "retired",
    "roles",
    "directory_cutover",
    "name_state",
    "pending_ops",
    "ticket_drain",
  ],
  MAILBOX: [
    "metadata",
    "messages",
    "events",
    "lease",
    "wake_attempts",
    "traffic",
    "traffic_outbox",
    "turn_starts",
    "name_revision",
    "name_outbox",
    "name_ticket_receipt",
  ],
};

export const omitted = {
  AGENT: [],
  AUTH_TOKENS: [],
  DESK: [],
  ISSUER: [
    "scan_reads",
    "peer_lookup_windows",
    "peer_lookup_receipts",
    "peer_lookup_slots",
  ],
  MAILBOX: [],
};

export const optional: Readonly<
  Record<keyof typeof tables, readonly string[]>
> = {
  AGENT: [],
  AUTH_TOKENS: [],
  DESK: [],
  ISSUER: [],
  MAILBOX: ["hosted_age", "hosted_skips"],
};

export const contract = JSON.stringify({
  omitted,
  optional,
  rows: "rowid",
  tables,
});

const Pass = Schema.Struct({
  failed: Schema.Int,
  finished: Schema.Int,
  lagMs: Schema.Int,
  quarantined: Schema.Boolean,
  queued: Schema.Int,
});

const Beacon = Schema.fromJsonString(
  Schema.Struct({
    contract: Schema.String,
    pass: Schema.optional(Pass),
    sampled: Schema.Int,
  })
);

export const beacon = (sampled: number, pass?: typeof Pass.Type) =>
  JSON.stringify({ contract, pass, sampled });

export const lastPass = (text: string) =>
  Option.getOrUndefined(Schema.decodeOption(Beacon)(text))?.pass;

const settled = 300_000;

export const passCuts = 300;

export const standbyFaults = (text: string, now: number) => {
  const pass = lastPass(text);

  const faults =
    pass === undefined
      ? ["No finished pass"]
      : (
          [
            ["No finished pass", now - pass.finished > settled],
            ["Cuts failed", pass.failed > 0],
            ["Cuts quarantined", pass.quarantined],
            ["Backlog too large", pass.queued > passCuts],
            ["Lag too long", pass.lagMs > settled],
          ] as const
        ).flatMap(([reason, raised]) => (raised ? [reason] : []));

  return { faults, pass };
};

export const pairing = (text: string, now: number) => {
  const held = Schema.decodeOption(Beacon)(text);

  if (Option.isNone(held) || held.value.contract !== contract) {
    return "differs";
  }

  return Math.abs(now - held.value.sampled) > settled ? "stale" : "paired";
};

export const Cell = Schema.Struct({
  binding: Schema.Literals([
    "MAILBOX",
    "AUTH_TOKENS",
    "ISSUER",
    "DESK",
    "AGENT",
  ]),
  name: Schema.NonEmptyString,
});

const watermark = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{16}:[0-9a-f]{16}$/u)
);

const Rows = Schema.Array(
  Schema.Array(Schema.Union([Schema.String, Schema.Int, Schema.Null]))
);

const Table = Schema.Struct({
  columns: Schema.NonEmptyArray(Schema.String),
  removed: Rows,
  rows: Rows,
});

export const Part = Schema.fromJsonString(Schema.Record(Schema.String, Rows));

export const maxParts = 4;

export const Snapshot = Schema.Struct({
  ...Cell.fields,
  data: Schema.Record(Schema.String, Table),
  parts: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))
    ).check(Schema.isMinLength(1), Schema.isMaxLength(maxParts))
  ),
  previous: Schema.NullOr(watermark),
  watermark,
}).check(
  Schema.makeFilter(
    ({ binding, parts, previous }) =>
      parts === undefined || (binding === "ISSUER" && previous === null),
    { expected: "parts only in a full copy of the issuer" }
  )
);

export const cellKey = (cell: typeof Cell.Type) =>
  `${cell.binding}:${cell.name}`;

export const pendingKey = (
  cut: Pick<typeof Snapshot.Type, "name" | "binding" | "watermark" | "previous">
) => `pending/${cellKey(cut)}/${cut.watermark}/${cut.previous ?? "seed"}`;

export const partKey = (
  cut: Pick<typeof Snapshot.Type, "name" | "binding" | "watermark">,
  digest: string
) => `parts/${cellKey(cut)}/${cut.watermark}/${digest}`;

export const coldFailure = "COLD_RESTORE_FAILED";

export const maxBytes = 4_000_000;

export const fauxDid = (did: string) =>
  /^did:web:cfpreview-[a-z0-9-]+\.test\.invalid$/u.test(did);

export const byExpiryName = (service: string) => `${service}#by-expiry`;

export const fauxCell = ({ binding, name }: typeof Cell.Type) => {
  if (binding === "ISSUER") {
    return name === "issuer";
  }

  const service = name.replace(/#by-expiry$/u, "");

  return (
    fauxDid(service) &&
    (service === name ||
      (binding === "AUTH_TOKENS" && name === byExpiryName(service)))
  );
};
