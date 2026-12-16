import { Schema } from "effect";

import { HookId } from "../../apps/billing-ingress/hook-contracts.ts";
import { AgentName } from "../../packages/ratking-client/src/name.ts";

const Text = Schema.NonEmptyString;

export const Severity = Schema.Literals(["critical", "high", "warn", "info"]);

export type SeverityValue = typeof Severity.Type;

export const SeverityMapping = Schema.Struct({
  default: Schema.optionalKey(Severity),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Severity)),
  monitors: Schema.optionalKey(Schema.Record(Schema.String, Severity)),
});

export type SeverityMappingValue = typeof SeverityMapping.Type;

export const HookRoute = Schema.Struct({
  cc: Schema.optionalKey(Schema.Array(AgentName).check(Schema.isMaxLength(4))),
  id: HookId,
  secret: Text,
  severity: Schema.optionalKey(SeverityMapping),
  to: AgentName,
});

export type HookRouteValue = typeof HookRoute.Type;

export const HookSettings = Schema.Struct({
  identity: Schema.optionalKey(Text),
  journal: Text,
  notify: AgentName,
  origin: Text,
  routes: Schema.Array(HookRoute).check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (routes) => new Set(routes.map(({ id }) => id)).size === routes.length,
      { expected: "unique hook ids" }
    ),
    Schema.makeFilter(
      (routes) =>
        new Set(routes.map(({ secret }) => secret)).size === routes.length,
      { expected: "a distinct webhook secret name per hook" }
    )
  ),
});

export type HookSettingsValue = typeof HookSettings.Type;
