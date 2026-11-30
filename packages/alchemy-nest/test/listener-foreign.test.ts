import { it } from "@effect/vitest";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { assess, collectHealth } from "../../../stacks/nest/health.ts";
import { makeFakeShell } from "../src/fake-shell.ts";
import { HostShell } from "../src/host-shell.ts";
import { stopUnlessServing } from "../src/listener-cleanup.ts";
import { declaredListeners } from "../src/listener-contract.ts";
import { listenerProbe } from "../src/listener-probe.ts";
import { assessListeners } from "../src/listeners.ts";

const address = "203.0.113.10";

const units = [
  "rat-king-seaweedfs.service",
  "rat-king-celld.service",
  "rat-king-claude-sidecar.service",
];

const cgroup = (unit: string) => `/user.slice/rat.slice/rat-king.slice/${unit}`;

const unitCgroups = new Map(units.map((unit) => [unit, cgroup(unit)]));

const clean = declaredListeners(address, true, false)
  .map(
    ({ address: bind, port, unit }) =>
      `LISTEN 0 4096 ${bind}:${port} 0.0.0.0:* users:(("celld",pid=7,fd=3)) cgroup:${cgroup(unit)}`
  )
  .join("\n");

const foreign = (process: string, pid: number, bind = "127.0.0.1") =>
  `LISTEN 0 128 ${bind}:18787 0.0.0.0:* users:(("${process}",pid=${pid},fd=9)) cgroup:/user.slice/session-3.scope`;

const scripted = Effect.fn("scripted")(function* scripted(
  output: string,
  calls: (readonly string[])[] = []
) {
  const fake = yield* makeFakeShell();

  return HostShell.of({
    ...fake.shell,
    exec: (argv) =>
      Effect.sync(() => {
        calls.push(argv);

        if (argv[0] === "ss") {
          return { code: 0, stdout: output };
        }

        if (argv.includes("--property=ControlGroup")) {
          const unit = argv.find((arg) => arg.endsWith(".service")) ?? "";

          return { code: 0, stdout: cgroup(unit) };
        }

        return { code: 0, stdout: "" };
      }),
  });
});

const naming = {
  pid: Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 }))
  ),
  process: Arbitrary.schema(
    Schema.Literals(["sshd-session", "ssh", "socat", "python3"])
  ),
};

const Stranger = Schema.Struct({
  bind: Schema.Literals(["127.0.0.1", "0.0.0.0", "[::]", "[::1]", address]),
  cgroup: Schema.Literals([
    "/user.slice/session-3.scope",
    "/user.slice/rat.slice/rat-king.slice/rat-king-tailnet.service",
    "/user.slice/rat.slice/rat-king.slice/rat-king-backup.service",
    "/user.slice/user-1001.slice/rat.slice/rat-king.slice/rat-king-celld.service",
    "",
  ]),
  port: Schema.Union([
    Schema.Literals(
      declaredListeners(address, true, true).map(({ port }) => port)
    ),
    Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 })),
  ]),
});

const stranger = ({
  bind,
  cgroup: path,
  port,
}: {
  readonly bind: string;
  readonly cgroup: string;
  readonly port: number;
}) =>
  `LISTEN 0 128 ${bind}:${port} 0.0.0.0:* users:(("stranger",pid=99,fd=9))${path === "" ? "" : ` cgroup:${path}`}`;

it.prop(
  "foreign listeners never change the gate's verdict, and a missing declared listener is never Ready",
  {
    drop: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: -1 }))
    ),
    foreigners: Arbitrary.schema(
      Schema.Array(Stranger).check(Schema.isMaxLength(8))
    ),
  },
  ({ drop, foreigners }) => {
    const ours = clean.split("\n").filter((_, index) => index !== drop);
    const missing = ours.length < clean.split("\n").length;

    const alone = assessListeners(
      ours.join("\n"),
      address,
      true,
      false,
      unitCgroups
    )._tag;

    const mixed = assessListeners(
      [...ours, ...foreigners.map(stranger)]
        .toSorted((a, b) => a.localeCompare(b))
        .join("\n"),
      address,
      true,
      false,
      unitCgroups
    )._tag;

    expect(mixed).toBe(alone);
    expect(mixed).toBe(missing ? "Waiting" : "Ready");
  }
);

it.effect.prop(
  "a foreign listener on a stack port passes the probe and stops nothing, address-agnostic",
  { ...naming, v6: Arbitrary.schema(Schema.Boolean) },
  ({ pid, process, v6 }) =>
    Effect.gen(function* foreignPort() {
      const calls: (readonly string[])[] = [];

      const output = `${clean}\n${foreign(process, pid, v6 ? "[::1]" : "127.0.0.1")}`;

      const result = yield* listenerProbe(
        yield* scripted(output, calls),
        address,
        true,
        false
      ).pipe(Effect.result);

      expect(Result.isSuccess(result)).toBe(true);
      expect(calls.some((argv) => argv.includes("stop"))).toBe(false);
    })
);

it.effect.prop(
  "units are stopped after a failed probe only when celld is not serving",
  { serving: Arbitrary.schema(Schema.Boolean) },
  ({ serving }) =>
    Effect.gen(function* cleanup() {
      const calls: (readonly string[])[] = [];

      yield* stopUnlessServing(
        yield* scripted("", calls),
        Effect.succeed(serving),
        ["rat-king-celld.service", "rat-king-seaweedfs.service"]
      );

      const stopped = calls.flatMap((argv) =>
        argv.includes("stop") ? [argv.at(-1) ?? ""] : []
      );

      expect(stopped.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(
        serving ? [] : ["rat-king-celld.service", "rat-king-seaweedfs.service"]
      );
    })
);

it.effect.prop(
  "the digest names a foreign listener and does not count it as ours",
  { ...naming, tailnet: Arbitrary.schema(Schema.Boolean) },
  ({ pid, process, tailnet }) =>
    Effect.gen(function* digest() {
      const output = `${clean}\n${
        tailnet
          ? `LISTEN 0 4096 0.0.0.0:${pid} 0.0.0.0:* users:(("${process}",pid=${pid},fd=9)) cgroup:/user.slice/rat.slice/rat-king.slice/rat-king-tailnet.service`
          : foreign(process, pid)
      }`;

      const inner = yield* scripted(output);

      const facts = yield* collectHealth(
        {
          exec: (argv) => {
            const command = argv.slice(4);

            return command[0] === "ss" ||
              command.includes("--property=ControlGroup")
              ? inner.exec(command)
              : Effect.succeed({ code: 1, stdout: "" });
          },
        },
        {
          backupRoot: "/srv/backups",
          bucket: "rat-king-cells",
          dataRoot: "/data",
          healthUrl: "http://192.0.2.10:18787/.well-known/celld/health",
          home: "/home/example",
          publicIPv4: address,
          sidecar: false,
        }
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("ok"))
            )
          )
        )
      );

      const wording = `port ${tailnet ? pid : 18_787} held by ${process} (pid ${pid}), not a Rat King unit`;

      expect(facts.listeners?.count).toBe(facts.listeners?.expected);
      expect(facts.listeners?.foreign).toStrictEqual([wording]);
      expect(assess(facts).reasons).toContain(wording);
    })
);
