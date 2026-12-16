import { Option, Predicate, Schema } from "effect";

import type { AlertValue } from "../../apps/billing-ingress/contracts.ts";
import { isJsonObject } from "../../apps/billing-ingress/contracts.ts";
import { Severity } from "./hook-config.ts";
import type {
  HookRouteValue,
  SeverityMappingValue,
  SeverityValue,
} from "./hook-config.ts";

export const SUMMARY_LIMIT = 280;

export const BODY_LIMIT = 24_000;

export const EXCERPT_LIMIT = 4000;

const Scalar = Schema.Union([Schema.Finite, Schema.String]);

const Fields = {
  body: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Array(Schema.Json)),
  monitorID: Schema.optionalKey(Schema.String),
  monitorURL: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  queryURL: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.NullOr(Scalar)),
};

export const AxiomNotification = Schema.Struct({
  ...Fields,
  action: Schema.Literals(["Open", "Closed"]),
  event: Schema.optionalKey(Schema.Struct(Fields)),
});

export type AxiomNotificationValue = typeof AxiomNotification.Type;

type FieldName = keyof typeof Fields;

const field = <K extends FieldName>(
  notification: AxiomNotificationValue,
  key: K
) => notification.event?.[key] ?? notification[key];

const rank: Record<SeverityValue, number> = {
  critical: 3,
  high: 2,
  info: 0,
  warn: 1,
};

const labelNames = (labels: readonly Schema.Json[] | undefined) =>
  (labels ?? []).flatMap((label) => {
    if (Predicate.isString(label)) {
      return [label];
    }

    if (isJsonObject(label) && Predicate.isString(label.name)) {
      return [label.name];
    }

    return [];
  });

const own = (
  record: Readonly<Record<string, SeverityValue>> | undefined,
  key: string | undefined
) =>
  record !== undefined && key !== undefined && Object.hasOwn(record, key)
    ? record[key]
    : undefined;

export const severityOf = (
  notification: AxiomNotificationValue,
  mapping: SeverityMappingValue | undefined
): SeverityValue => {
  const byMonitor =
    own(mapping?.monitors, field(notification, "monitorID")) ??
    own(mapping?.monitors, field(notification, "name"));

  if (byMonitor !== undefined) {
    return byMonitor;
  }

  const [byLabel] = labelNames(field(notification, "labels"))
    .flatMap((label) => {
      const value = own(mapping?.labels, label);

      return value === undefined ? [] : [value];
    })
    .toSorted((left, right) => rank[right] - rank[left]);

  if (byLabel !== undefined) {
    return byLabel;
  }

  const declared = Schema.decodeUnknownOption(Severity)(
    field(notification, "severity")?.toLowerCase()
  );

  return Option.getOrElse(declared, () => mapping?.default ?? "warn");
};

export const wakes = (
  action: AxiomNotificationValue["action"],
  severity: SeverityValue
) => action === "Open" && rank[severity] >= rank.high;

const GO_TIME =
  /^(?<date>\d{4}-\d{2}-\d{2})[ T](?<time>\d{2}:\d{2}:\d{2})(?<fraction>\.\d+)?(?: ?(?<zone>Z|[+-]\d{2}:?\d{2}))?(?: UTC)?$/u;

export const parseAxiomTime = (text: string | undefined) => {
  const groups =
    text === undefined ? undefined : GO_TIME.exec(text.trim())?.groups;

  if (groups === undefined) {
    return Option.none<number>();
  }

  const { date = "", time = "", fraction = "", zone = "Z" } = groups;
  const offset = zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  const millis = Date.parse(`${date}T${time}${fraction.slice(0, 4)}${offset}`);

  return Number.isFinite(millis) ? Option.some(millis) : Option.none<number>();
};

const pacific = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  timeZone: "America/Los_Angeles",
});

export const formatPacific = (millis: number) => `${pacific.format(millis)} PT`;

const optional = (label: string, text: string | undefined) =>
  text === undefined || text === "" ? [] : [`${label}: ${text}`];

const oneLine = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

export interface HookMail {
  readonly to: string;
  readonly cc: readonly string[];
  readonly summary: string;
  readonly body: string;
  readonly wake: boolean;
}

export const hookMail = (
  route: HookRouteValue,
  alert: AlertValue
): HookMail => {
  const recipients = { cc: route.cc ?? [], to: route.to };
  const decoded = Schema.decodeUnknownOption(AxiomNotification)(alert.payload);
  const raw = JSON.stringify(alert.payload, null, 2);

  if (Option.isNone(decoded)) {
    return {
      ...recipients,
      body: [
        `Hook ${route.id} received a payload that is not an Axiom notification.`,
        `Received ${formatPacific(alert.receivedAt)}. Raw excerpt, capped at ${EXCERPT_LIMIT} characters:`,
        "",
        raw.slice(0, EXCERPT_LIMIT),
      ].join("\n"),
      summary: clip(
        oneLine(
          `${route.id}: unrecognized alert payload, ${formatPacific(alert.receivedAt)}`
        ),
        SUMMARY_LIMIT
      ),
      wake: false,
    };
  }

  const notification = decoded.value;
  const severity = severityOf(notification, route.severity);
  const state = notification.action === "Open" ? "firing" : "resolved";

  const name =
    field(notification, "name") ??
    field(notification, "title") ??
    field(notification, "monitorID") ??
    "monitor";

  const value = field(notification, "value");

  const valueText =
    value === undefined || value === null ? "n/a" : String(value);

  const time = formatPacific(
    Option.getOrElse(
      parseAxiomTime(field(notification, "timestamp")),
      () => alert.receivedAt
    )
  );

  return {
    ...recipients,
    body: clip(
      [
        `Monitor: ${name}`,
        `State: ${state}`,
        `Severity: ${severity}`,
        `Value: ${valueText}`,
        `Time: ${time}`,
        ...optional("Detail", field(notification, "body")),
        ...optional("Description", field(notification, "description")),
        ...optional("Monitor", field(notification, "monitorURL")),
        ...optional("Query", field(notification, "queryURL")),
        "",
        "Payload:",
        raw,
      ].join("\n"),
      BODY_LIMIT
    ),
    summary: clip(
      oneLine(
        `${route.id} ${severity}: ${name} ${state}, value ${valueText}, ${time}`
      ),
      SUMMARY_LIMIT
    ),
    wake: wakes(notification.action, severity),
  };
};
