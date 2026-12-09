export { Main, RecordMetadata, Thing } from "./src/agentgraph.envReport.ts";

export type { MainValue, ThingValue } from "./src/agentgraph.envReport.ts";

const maxErrorCodeUnits = 1024;

const truncationMarker = "…[truncated]";

export const truncateError = (text: string): string => {
  if (text.length <= maxErrorCodeUnits) {
    return text;
  }

  const end = maxErrorCodeUnits - truncationMarker.length;

  const splitsPair = (text.codePointAt(end - 1) ?? 0) > 0xff_ff;

  return text.slice(0, splitsPair ? end - 1 : end) + truncationMarker;
};
