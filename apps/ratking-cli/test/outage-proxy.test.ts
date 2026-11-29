import { createConnection, createServer } from "node:net";

import { it } from "@effect/vitest";
import type { StepFailed } from "@rat-king/ratking-client/client-proof";
import { Arbitrary, Effect, Predicate, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { expect } from "vitest";

import { outageProxy } from "../src/client-proof.ts";
import type { OutageProxy } from "../src/client-proof.ts";

interface Model {
  up: boolean;
}

interface Real {
  readonly proxy: OutageProxy;
}

const echoServer = Effect.acquireRelease(
  Effect.callback<ReturnType<typeof createServer>>((resume) => {
    const server = createServer((socket) => {
      socket
        .on("error", () => {
          socket.destroy();
        })
        .pipe(socket);
    });

    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed(server));
    });
  }),
  (server) =>
    Effect.sync(() => {
      server.close();
    })
);

const echoes = (url: string) =>
  Effect.callback<boolean>((resume) => {
    const { port } = new URL(url);
    const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
    let seen = "";

    socket.on("connect", () => {
      socket.write("ping");
    });
    socket.on("data", (chunk) => {
      seen += chunk.toString();

      if (seen === "ping") {
        socket.destroy();
        resume(Effect.succeed(true));
      }
    });
    socket.on("error", () => {
      resume(Effect.succeed(false));
    });
    socket.on("close", () => {
      resume(Effect.succeed(seen === "ping"));
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () => Effect.succeed(false),
    })
  );

const Step = Schema.Literals(["refuse", "restore", "probe"]);

type StepValue = typeof Step.Type;

const actions: Record<
  StepValue,
  (proxy: OutageProxy) => Effect.Effect<void, StepFailed>
> = {
  probe: () => Effect.void,
  refuse: (proxy) => proxy.refuse,
  restore: (proxy) => proxy.restore,
};

const nextUp: Record<StepValue, (up: boolean) => boolean> = {
  probe: (up) => up,
  refuse: () => false,
  restore: () => true,
};

// oxlint-disable-next-line typescript/promise-function-async -- fast-check owns the async command boundary.
const settle = (effect: Effect.Effect<void, StepFailed>) =>
  // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check owns the async command boundary.
  Effect.runPromise(effect);

const command = (step: StepValue): AsyncCommand<Model, Real> => ({
  check: (model) => step !== "restore" || !model.up,
  // oxlint-disable-next-line typescript/promise-function-async -- fast-check owns the async command boundary.
  run: (model, real) =>
    settle(
      Effect.gen(function* stepThenProbe() {
        yield* actions[step](real.proxy);
        model.up = nextUp[step](model.up);

        expect(yield* echoes(real.proxy.url)).toBe(model.up);
      })
    ),
  toString: () => step,
});

it.effect.prop(
  "the outage proxy forwards exactly while it is up, and restore brings back the same address",
  {
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(1), Schema.isMaxLength(8))
    ),
  },
  ({ steps }) =>
    Effect.gen(function* proxyModel() {
      const echo = yield* echoServer;
      const address = echo.address();

      const port =
        Predicate.hasProperty(address, "port") &&
        Predicate.isNumber(address.port)
          ? address.port
          : 0;

      const proxy = yield* outageProxy(new URL(`http://127.0.0.1:${port}`));

      yield* Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({ model: { up: true }, real: { proxy } }),
          steps.map(command)
        )
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 15 } }
);
