import { Config, Data, Effect, FileSystem, Schema } from "effect";

import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { must } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Node } from "../../packages/alchemy-nest/src/inventory-schema.ts";
import { fleetMemoryLimits } from "./stop-memory.ts";

export const stageName = Config.schema(
  Schema.Literals(["proof", "pilot", "fleet"]),
  "RAT_KING_STAGE"
).pipe(Config.withDefault("proof"));

const units: readonly string[] = ["", "K", "M", "G", "T"];

const gib = 1024 ** 3;

const memoryBytes = (limit: string) => {
  const parts =
    /^(?<whole>0|[1-9]\d*)(?:\.(?<fraction>\d+))?(?<unit>[KMGT]?)$/u.exec(
      limit
    )?.groups;

  if (parts === undefined) {
    return null;
  }

  const fraction = parts.fraction ?? "";
  const exponent = BigInt(units.indexOf(parts.unit ?? ""));

  const bytes =
    (BigInt(`${parts.whole ?? ""}${fraction}`) * 1024n ** exponent) /
    10n ** BigInt(fraction.length);

  return bytes > 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(bytes)
    : null;
};

const memoryLimit = (bytes: number) => {
  const exponent = units.findLastIndex(
    (_, index) => bytes % 1024 ** index === 0
  );

  return `${bytes / 1024 ** exponent}${units[exponent] ?? ""}`;
};

export interface CelldMemoryLimits {
  readonly memoryHigh: string | undefined;
  readonly memoryMax: string;
}

export const celldMemoryLimits = (node: Node): CelldMemoryLimits => {
  if (node.celldMemoryMax === undefined) {
    return fleetMemoryLimits.celld;
  }

  const max = memoryBytes(node.celldMemoryMax);

  if (max === memoryBytes(fleetMemoryLimits.celld.memoryMax)) {
    return fleetMemoryLimits.celld;
  }

  return {
    memoryHigh: max === null || max <= gib ? undefined : memoryLimit(max - gib),
    memoryMax: node.celldMemoryMax,
  };
};

export class FleetMemoryBudgetRefused extends Data.TaggedError(
  "FleetMemoryBudgetRefused"
)<{ readonly message: string }> {}

const guestCapacityScript = String.raw`
import pathlib
total=next(line for line in pathlib.Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemTotal:'))
_,amount,unit=total.split()
if unit!='kB':
    raise ValueError('Unexpected MemTotal unit')
print(int(amount)*1024)
`;

export const guestCapacity = (shell: Pick<Interface, "exec">) =>
  must(shell, ["python3", "-c", guestCapacityScript]);

export const checkGuestCapacity = (slice: string, reading: string) => {
  const cap = memoryBytes(slice);
  const declared = fleetMemoryLimits.guestMiB * 1024 ** 2;

  if (
    reading.trim() !== String(declared) ||
    cap === null ||
    cap + 4 * gib > declared
  ) {
    return Effect.fail(
      new FleetMemoryBudgetRefused({
        message: `FleetMemoryBudgetRefused: require lxcfs MemTotal of ${fleetMemoryLimits.guestMiB} MiB and 4 GiB outside the slice; slice=${slice}. Check the target guest before shipping.`,
      })
    );
  }

  return Effect.void;
};

export const verifyFleetGuest = Effect.fn("Nest.verifyFleetGuest")(
  function* verifyFleetGuest(
    shell: Pick<Interface, "exec">,
    read: typeof guestCapacity = guestCapacity
  ) {
    const slice = yield* Config.String("RAT_KING_SLICE_MEMORY_MAX").pipe(
      Config.withDefault(fleetMemoryLimits.slice)
    );

    const reading = yield* read(shell);

    yield* checkGuestCapacity(slice, reading);
  }
);

const checkFleetMemory = (slice: string, celld: CelldMemoryLimits) => {
  const storage = fleetMemoryLimits.seaweedfs.memoryHigh;
  const available = memoryBytes(slice);

  if (
    memoryBytes(celld.memoryMax) !==
    memoryBytes(fleetMemoryLimits.celld.memoryMax)
  ) {
    return Effect.fail(
      new FleetMemoryBudgetRefused({
        message: `FleetMemoryBudgetRefused: inventory celldMemoryMax=${celld.memoryMax} does not match the declared fleet pair. Remove the override before shipping.`,
      })
    );
  }

  const node = memoryBytes(celld.memoryHigh ?? "");
  const store = memoryBytes(storage);

  if (
    available === null ||
    node === null ||
    store === null ||
    available < node + store
  ) {
    return Effect.fail(
      new FleetMemoryBudgetRefused({
        message: `FleetMemoryBudgetRefused: RAT_KING_SLICE_MEMORY_MAX=${slice} must cover celld MemoryHigh (${celld.memoryHigh}) plus SeaweedFS MemoryHigh (${storage}). Set an absolute byte or K/M/G/T limit that fits the guest before shipping.`,
      })
    );
  }

  return available === node + store
    ? Effect.logWarning(
        "Fleet memory highs fill the slice. Bursts and concurrent backup need slack from other members; the parent can OOM below individual caps."
      )
    : Effect.void;
};

export const workerIPv4 = (
  stage: "proof" | "pilot" | "fleet",
  node: Node
): string => (stage === "pilot" ? "127.0.0.1" : node.tailnetIPv4);

export const workerUrl = (
  stage: "proof" | "pilot" | "fleet",
  node: Node
): string => `http://${workerIPv4(stage, node)}:18787`;

export const configuration = Effect.fn("Nest.configuration")(
  function* configuration(node: Node) {
    const stage = yield* stageName;
    const pilot = stage === "pilot";
    const mailboxOnly = stage !== "proof";

    const mode = yield* Config.schema(
      Schema.Literals(["faux", "gateway"]),
      "RAT_KING_AGENT_MODEL"
    ).pipe(Config.withDefault("faux"));

    const sidecar = yield* Config.Boolean("RAT_KING_CLAUDE_SIDECAR").pipe(
      Config.withDefault(false)
    );

    const model = yield* Config.schema(
      Schema.Literals(["gpt-6-sol", "claude-opus-5-5"]),
      "MODEL_GATEWAY_MODEL"
    ).pipe(Config.withDefault("gpt-6-sol"));

    if (
      (model === "claude-opus-5-5" && !sidecar) ||
      (mode === "faux" && sidecar)
    ) {
      return yield* Effect.die("Unsupported hosted model configuration");
    }

    if (mailboxOnly && (mode !== "faux" || sidecar)) {
      return yield* Effect.die(
        "Mailbox-only stages refuse hosted models and sidecars"
      );
    }

    const memoryMax = yield* Config.String("RAT_KING_SLICE_MEMORY_MAX").pipe(
      Config.withDefault(
        { fleet: fleetMemoryLimits.slice, pilot: "1536M", proof: "4G" }[stage]
      )
    );

    const nodeMemory: CelldMemoryLimits =
      stage === "fleet"
        ? celldMemoryLimits(node)
        : { memoryHigh: undefined, memoryMax: node.celldMemoryMax ?? "8G" };

    if (stage === "fleet") {
      yield* checkFleetMemory(memoryMax, nodeMemory);
    }

    const fs = yield* FileSystem.FileSystem;

    return {
      cpuQuota: { fleet: "500%", pilot: "150%", proof: "300%" }[stage],
      gatewayUrl:
        mode === "gateway"
          ? yield* Config.String("MODEL_GATEWAY_BASE_URL")
          : "",
      hostedDid: mailboxOnly ? "" : yield* Config.String("RAT_KING_REMOTE_DID"),
      mailboxOnly,
      memoryMax,
      mode,
      model,
      nodeMemoryHigh: nodeMemory.memoryHigh,
      nodeMemoryMax: nodeMemory.memoryMax,
      pilot,
      remoteAgent: mailboxOnly
        ? ""
        : yield* Config.String("RAT_KING_REMOTE_AGENT"),
      secretName:
        mode === "gateway"
          ? yield* Config.String("RAT_KING_MODEL_GATEWAY_SECRET_NAME")
          : "",
      sidecar,
      sidecarBundle: sidecar
        ? yield* fs.readFileString(
            yield* Config.String("RAT_KING_SIDECAR_OUTPUT")
          )
        : "",
      storageCpuQuota: stage === "fleet" ? "300%" : undefined,
      workerIPv4: workerIPv4(stage, node),
      workerUrl: workerUrl(stage, node),
    };
  }
);
