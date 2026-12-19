import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

export interface ProcessProbeValue {
  readonly pid: number;
  readonly alive: (pid: number) => boolean;
}

const PermissionDenied = Schema.Struct({ code: Schema.Literal("EPERM") });

export const pidAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return Schema.is(PermissionDenied)(error);
  }
};

export const ProcessProbe = Context.Reference<ProcessProbeValue>(
  "RatKing.ProcessProbe",
  { defaultValue: () => ({ alive: pidAlive, pid: process.pid }) }
);
