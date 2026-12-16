import { Option, Predicate, Schema } from "effect";

import type { AlertValue } from "../../apps/billing-ingress/contracts.ts";
import { isJsonObject } from "../../apps/billing-ingress/contracts.ts";
import { findSecret } from "../../packages/ratking-client/src/secret-guard.ts";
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

export const Action = Schema.Literals(["Open", "Closed"]);

const Fields = {
  action: Action,
  body: Schema.String,
  description: Schema.String,
  labels: Schema.Array(Schema.Json),
  monitorID: Schema.String,
  monitorURL: Schema.String,
  name: Schema.String,
  queryURL: Schema.String,
  severity: Schema.String,
  timestamp: Schema.String,
  title: Schema.String,
  value: Schema.NullOr(Scalar),
};

export const AxiomNotification = Schema.Struct({
  action: Schema.optionalKey(Fields.action),
  body: Schema.optionalKey(Fields.body),
  description: Schema.optionalKey(Fields.description),
  labels: Schema.optionalKey(Fields.labels),
  monitorID: Schema.optionalKey(Fields.monitorID),
  monitorURL: Schema.optionalKey(Fields.monitorURL),
  name: Schema.optionalKey(Fields.name),
  queryURL: Schema.optionalKey(Fields.queryURL),
  severity: Schema.optionalKey(Fields.severity),
  timestamp: Schema.optionalKey(Fields.timestamp),
  title: Schema.optionalKey(Fields.title),
  value: Schema.optionalKey(Fields.value),
});

export type AxiomNotificationValue = typeof AxiomNotification.Type;

type FieldName = keyof AxiomNotificationValue;

export const readNotification = (
  payload: Schema.Json
): AxiomNotificationValue => {
  const sources = isJsonObject(payload)
    ? [payload.event, payload].filter(
        (source): source is Schema.JsonObject =>
          source !== undefined && isJsonObject(source)
      )
    : [];

  const picked = Object.fromEntries(
    Object.entries(Fields).flatMap(([key, schema]) => {
      const found = sources
        .filter((source) => Object.hasOwn(source, key))
        .find((source) => Schema.is(schema)(source[key]));

      return found === undefined ? [] : [[key, found[key]]];
    })
  );

  return Schema.decodeUnknownSync(AxiomNotification)(picked);
};

const field = <K extends FieldName>(
  notification: AxiomNotificationValue,
  key: K
) => notification[key];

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

export const wakes = (action: typeof Action.Type, severity: SeverityValue) =>
  action === "Open" && rank[severity] >= rank.high;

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

const composeMail = (route: HookRouteValue, alert: AlertValue): HookMail => {
  const recipients = { cc: route.cc ?? [], to: route.to };
  const notification = readNotification(alert.payload);
  const raw = JSON.stringify(alert.payload, null, 2);

  const action = Option.fromNullishOr(notification.action);

  if (Option.isNone(action)) {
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

  const severity = severityOf(notification, route.severity);
  const state = action.value === "Open" ? "firing" : "resolved";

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
    wake: wakes(action.value, severity),
  };
};

export const REDACTED = "[redacted]";

const SENSITIVE_KEY =
  /authorization|cookie|password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|credential/iu;

const leaks = (text: string) => Option.isSome(findSecret({ body: text }));

export const redactJson = (value: Schema.Json): Schema.Json => {
  if (Predicate.isString(value)) {
    return leaks(value) ? REDACTED : value;
  }

  if (Array.isArray(value)) {
    return value.map(redactJson);
  }

  if (!isJsonObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (SENSITIVE_KEY.test(key) && !Predicate.isNull(entry)) {
        return [key, REDACTED];
      }

      const scalar = Predicate.isString(entry) || Predicate.isNumber(entry);

      if (scalar && leaks(`${key}: ${String(entry)}`)) {
        return [key, REDACTED];
      }

      return [key, redactJson(entry)];
    })
  );
};

export const withholdLeaks = (
  route: HookRouteValue,
  alert: AlertValue,
  mail: HookMail
): HookMail => {
  if (Option.isNone(findSecret({ body: mail.body, summary: mail.summary }))) {
    return mail;
  }

  return {
    ...mail,
    body: `Hook ${route.id} withheld this alert's text: it still looked like it carried a credential after redaction. Received ${formatPacific(alert.receivedAt)}; alert id ${alert.id}.`,
    summary: clip(
      `${route.id}: alert text withheld (credential-shaped content), ${formatPacific(alert.receivedAt)}`,
      SUMMARY_LIMIT
    ),
  };
};

export const hookMail = (route: HookRouteValue, alert: AlertValue): HookMail =>
  withholdLeaks(
    route,
    alert,
    composeMail(route, { ...alert, payload: redactJson(alert.payload) })
  );
