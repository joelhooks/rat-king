import { Data, Effect } from "effect";

import { must } from "./host-shell.ts";
import type { Interface } from "./host-shell.ts";
import {
  declaredListeners,
  listenerUnits,
} from "./instance-listener-contract.ts";
import type { InstanceLayout } from "./instance.ts";
import { foreignReport } from "./listener-report.ts";
import type { ListenerRow } from "./listener-report.ts";

export type ListenerAssessment =
  | { readonly _tag: "Ready"; readonly receipt: string }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Early"; readonly receipt: string }
  | { readonly _tag: "Violation"; readonly receipt: string };

const Assessment = Data.taggedEnum<ListenerAssessment>();

export class ListenerExposure extends Data.TaggedError("ListenerExposure")<{
  readonly receipt: string;
}> {}

export interface OwnedListener extends ListenerRow {
  readonly unit: string;
}

export interface ListenerClasses {
  readonly owned: readonly OwnedListener[];
  readonly foreign: readonly ListenerRow[];
}

const listenerKey = ({
  unit,
  address,
  port,
}: {
  readonly unit: string;
  readonly address: string;
  readonly port: number;
}) => `${unit}|${address}|${port}`;

const declaredUnits = (layout?: InstanceLayout) =>
  layout === undefined ? listenerUnits : [layout.storeUnit, layout.nodeUnit];

const stackPorts = (layout?: InstanceLayout) =>
  new Set(
    layout === undefined
      ? declaredListeners("", true, true).map(({ port }) => port)
      : Object.values(layout.ports)
  );

const nearStack = (cgroup: string, layout?: InstanceLayout) =>
  cgroup
    .split("/")
    .some((part) =>
      layout === undefined
        ? part === "rat-king.slice" || part.startsWith("rat-king-")
        : part === layout.slice || declaredUnits(layout).includes(part)
    );

const owner = (
  cgroup: string | undefined,
  unitCgroups: ReadonlyMap<string, string>,
  units: readonly string[]
) =>
  cgroup === undefined
    ? undefined
    : units.find((name) => {
        const own = unitCgroups.get(name);

        return (
          own !== undefined && (cgroup === own || cgroup.startsWith(`${own}/`))
        );
      });

export const classifyListeners = (
  text: string,
  unitCgroups: ReadonlyMap<string, string> = new Map(),
  layout?: InstanceLayout
): ListenerClasses => {
  const owned: OwnedListener[] = [];
  const foreign: ListenerRow[] = [];
  const ports = stackPorts(layout);
  const units = declaredUnits(layout);

  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("State")) {
      continue;
    }

    const local = line.trim().split(/\s+/u)[3] ?? "";
    const separator = local.lastIndexOf(":");
    const address = local.slice(0, separator).replaceAll(/^\[|\]$/gu, "");
    const port = Number(local.slice(separator + 1));
    const cgroup = /(?:^|\s)cgroup:(?<path>\/\S+)/u.exec(line)?.groups?.path;
    const unit = owner(cgroup, unitCgroups, units);

    if (unit !== undefined) {
      owned.push({ address, line, port, unit });
    } else if (
      ports.has(port) ||
      (cgroup !== undefined && nearStack(cgroup, layout))
    ) {
      foreign.push({ address, line, port, unit: undefined });
    }
  }

  return { foreign, owned };
};

export const warnForeign = (
  text: string,
  unitCgroups: ReadonlyMap<string, string>,
  layout?: InstanceLayout
) => {
  const { foreign } = classifyListeners(text, unitCgroups, layout);

  return foreign.length === 0
    ? Effect.void
    : Effect.logWarning("FOREIGN_LISTENERS", foreignReport(foreign).join("; "));
};

export const assessListeners = (
  text: string,
  publicIPv4: string,
  nodeExpected: boolean,
  sidecarExpected = false,
  unitCgroups: ReadonlyMap<string, string> = new Map(),
  layout?: InstanceLayout
): ListenerAssessment => {
  const declared = new Set(
    declaredListeners(publicIPv4, true, true, layout).map(listenerKey)
  );

  const remaining = new Set(
    declaredListeners(publicIPv4, nodeExpected, sidecarExpected, layout).map(
      listenerKey
    )
  );

  const seen = new Set<string>();
  const lines: string[] = [];
  let early = false;

  for (const row of classifyListeners(text, unitCgroups, layout).owned) {
    lines.push(row.line);

    const key = listenerKey(row);

    if (!declared.has(key) || seen.has(key)) {
      return Assessment.Violation({ receipt: lines.join("\n") });
    }

    seen.add(key);
    early ||= !remaining.delete(key);
  }

  if (early) {
    return Assessment.Early({ receipt: lines.join("\n") });
  }

  return remaining.size === 0
    ? Assessment.Ready({ receipt: lines.join("\n") })
    : Assessment.Waiting();
};

export const readListeners = Effect.fn("Listeners.read")(function* read(
  shell: Pick<Interface, "exec">,
  layout?: InstanceLayout
) {
  const unitCgroups = new Map<string, string>();

  for (const unit of declaredUnits(layout)) {
    const result = yield* shell.exec([
      "systemctl",
      "--user",
      "show",
      unit,
      "--property=ControlGroup",
      "--value",
    ]);

    const cgroup = result.stdout.trim();

    if (
      result.code === 0 &&
      /^\/\S+$/u.test(cgroup) &&
      cgroup.endsWith(`/${unit}`)
    ) {
      unitCgroups.set(unit, cgroup);
    }
  }

  const text = yield* must(shell, ["ss", "-H", "-ltnp", "--cgroup"]);

  return { text, unitCgroups };
});
