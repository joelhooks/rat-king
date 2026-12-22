import { fromEnv } from "@alchemy.run/cloudflare/Credentials";
import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import { Cell } from "@rat-king/mailbox/replica";
import { Console, Effect, Layer, Option } from "effect";
import { Argument, Command } from "effect/cli";

import { freshInputs } from "../../cf-measure/identities.ts";
import { connect } from "./cloud.ts";
import type { Cloud } from "./cloud.ts";
import { cost, cron } from "./meters.ts";
import {
  check,
  clean,
  closed,
  inspect,
  mint,
  probeStatus,
  readTag,
  start,
  status,
} from "./probe.ts";

const print = <E, R>(lines: Effect.Effect<readonly string[], E, R>) =>
  lines.pipe(
    Effect.flatMap((passed) =>
      Effect.forEach(passed, (line) => Console.log(line), { discard: true })
    )
  );

const live = <E, R>(
  run: (cloud: Cloud) => Effect.Effect<readonly string[], E, R>
) => print(connect.pipe(Effect.flatMap(run)));

const tag = Argument.String("tag");

const cell = {
  binding: Argument.Literals("binding", Cell.fields.binding.literals),
  name: Argument.String("name"),
};

const command = Command.make("cf-replica-drill").pipe(
  Command.withSubcommands([
    Command.make("plan", {}, () =>
      print(mint.pipe(Effect.map((minted) => [`PROBE_TAG ${minted}`])))
    ),
    Command.make("fixture", {}, () =>
      print(
        freshInputs(2).pipe(Effect.map((inputs) => [JSON.stringify(inputs)]))
      )
    ),
    Command.make("credential", {}, () =>
      live(() => Effect.succeed(["CREDENTIAL_PASS"]))
    ),
    Command.make("closed", {}, () => live(closed)),
    Command.make("cron", {}, () => live(cron)),
    Command.make("start", { tag }, (options) =>
      live((cloud) => start(cloud, options.tag))
    ),
    Command.make("check", { tag }, (options) =>
      live((cloud) => check(cloud, options.tag))
    ),
    Command.make("clean", { tag }, (options) =>
      live((cloud) => clean(cloud, options.tag))
    ),
    Command.make("inspect", cell, (options) =>
      live((cloud) => inspect(cloud, options))
    ),
    Command.make(
      "status",
      {
        tag,
        ...cell,
        step: Argument.Literals("step", ["seed", "delta"]).pipe(
          Argument.optional
        ),
      },
      ({ binding, name, step, ...options }) =>
        live((cloud) =>
          status(
            cloud,
            options.tag,
            { binding, name },
            Option.getOrUndefined(step)
          )
        )
    ),
    Command.make(
      "probe-status",
      { original: Argument.String("original-tag"), tag },
      (options) =>
        live((cloud) => probeStatus(cloud, options.tag, options.original))
    ),
    Command.make(
      "cost",
      {
        cuts: Argument.Int("cuts"),
        minutes: Argument.Int("minutes"),
        tag,
      },
      ({ cuts, minutes, ...options }) =>
        live((cloud) =>
          readTag(options.tag).pipe(
            Effect.flatMap(({ minted }) =>
              cost(cloud, minted, { cuts, minutes })
            )
          )
        )
    ),
  ])
);

NodeRuntime.runMain(
  Command.runWith(command, { version: "0.1.0" })(process.argv.slice(2)).pipe(
    Effect.provide([
      NodeHttpClient.layerUndici,
      fromEnv(),
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    ])
  )
);
