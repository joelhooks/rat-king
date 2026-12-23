import { it } from "@effect/vitest";
import { Duration, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { renderUnits } from "../src/instance-units.ts";
import { nodeUnit } from "../src/service-units.ts";
import {
  STORAGE_READY_BOUND,
  STORAGE_READY_POLL,
  waitForStorage,
} from "../src/storage-readiness.ts";

const bound = Duration.toMillis(STORAGE_READY_BOUND);

const poll = Duration.toMillis(STORAGE_READY_POLL);

it.effect.prop(
  "the storage wait returns once the bucket accepts a write, and otherwise gives up at the bound, never later, so celld still starts",
  [
    Schema.Struct({
      mode: Schema.Literals(["ready", "refusing", "hung"]),
      pending: Schema.Int.check(
        Schema.isBetween({ maximum: (bound / poll) * 2, minimum: 0 })
      ),
    }),
  ],
  ([input]) =>
    Effect.gen(function* readiness() {
      let calls = 0;

      const child = yield* Effect.forkChild(
        waitForStorage(
          {
            exec: (argv) =>
              input.mode === "hung"
                ? Effect.never
                : Effect.sync(() => {
                    expect(argv.at(-1)).toBe("writable");
                    calls += 1;

                    return {
                      code: 0,
                      stdout: JSON.stringify({
                        status:
                          input.mode === "ready" && calls > input.pending
                            ? 200
                            : 503,
                      }),
                    };
                  }),
          },
          {
            bucket: "fixture.invalid",
            endpoint: "http://127.0.0.1:8333",
            home: "/home/example",
          }
        )
      );

      const readyAt = input.pending * poll;
      const gives = input.mode === "ready" && readyAt < bound;
      const settlesAt = gives ? readyAt : bound;

      if (settlesAt > 0) {
        yield* TestClock.adjust(Duration.millis(settlesAt - 1));
        expect(child.pollUnsafe()).toBeUndefined();
      }

      yield* TestClock.adjust(Duration.millis(settlesAt > 0 ? 1 : 0));
      expect(child.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(child)).toBe(gives ? "Ready" : "TimedOut");

      if (gives) {
        expect(calls).toBe(input.pending + 1);
      }
    })
);

it.effect.prop(
  "restart-gated declarations include storage readiness before node ExecStart",
  [Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }))],
  ([octet]) =>
    Effect.sync(() => {
      const host = {
        dataRoot: "/data/example",
        home: "/home/example",
        ssh: "host.invalid",
        tailnetIPv4: `192.0.2.${octet}`,
      };

      const unit = nodeUnit({
        binary: "/opt/celld",
        data: "/data",
        environment: "/env",
        host,
        restartGate: { address: host.tailnetIPv4, path: "/gate" },
        restartOn: [],
      });

      expect(
        unit.sections
          .flatMap((section) => section.lines)
          .filter(([name]) => name === "ExecStartPre")
      ).toEqual([["ExecStartPre", expect.stringContaining("before-node")]]);
    })
);

it.effect.prop(
  "the storage wait alone adds one ignorable step to celld, leaves every other unit alone, and gives way to a full restart gate",
  [Schema.Struct({ gated: Schema.Boolean, named: Schema.Boolean })],
  ([{ gated, named }]) =>
    Effect.sync(() => {
      const host = {
        dataRoot: "/srv/example/mailbox",
        home: "/home/example",
        ssh: "example",
        tailnetIPv4: "203.0.113.10",
      };

      const props = named
        ? { dataRoot: "/srv/example/one", instance: "one", portBase: 31_440 }
        : {};

      const render = (storageWait: boolean) =>
        renderUnits(host, props, {
          celld: { restartGate: gated, storageWait },
          seaweed: { restartGate: gated },
        });

      const instance = named ? "one" : "rat-king";
      const waiting = render(true);

      const added = render(false).flatMap(({ path, text }, index) => {
        const before = text.split("\n");
        const after = waiting[index]?.text.split("\n") ?? [];
        const extra = after.filter((line) => !before.includes(line));

        expect(after.filter((line) => !extra.includes(line))).toEqual(before);

        return extra.map((line) => [path.split("/").at(-1), line]);
      });

      expect(added).toEqual(
        gated
          ? []
          : [
              [
                `${instance}-celld.service`,
                `ExecStartPre=-/usr/bin/timeout -k 5 150 /usr/local/bin/node "/home/example/.local/share/${instance}/bin/storage-wait.mjs" 127.0.0.1 before-node${named ? ' "one" 31440 "/srv/example/one"' : ""}`,
              ],
            ]
      );
    })
);
