import { it } from "@effect/vitest";
import { assertTestCoverage, testPaths } from "@xstate/test/paths";
import { Effect } from "effect";
import { expect } from "vitest";
import type { EventFromLogic } from "xstate";

import type { AlarmStateValue } from "../../../stacks/nest/alarm-config.ts";
import {
  advanceAlarm,
  alarmMachine,
  emptyAlarm,
} from "../../../stacks/nest/alarm-machine.ts";

type AlarmEvent = EventFromLogic<typeof alarmMachine>;

type Phase = AlarmStateValue["value"];

type Outcome = readonly [Phase, ReturnType<typeof advanceAlarm>["notice"]];

const ledger: Record<Phase, Record<AlarmEvent["type"], Outcome>> = {
  firing: { firing: ["firing", "none"], ok: ["recovered", "clear"] },
  ok: { firing: ["firing", "fire"], ok: ["ok", "none"] },
  recovered: { firing: ["firing", "fire"], ok: ["ok", "none"] },
};

const phases = ["firing", "ok", "recovered"] as const;

const firstAt = 1000;

const repeatAt = 1500;

const recoveredAt = 2000;

const nextIncidentAt = 3000;

const renotifyMs = 60_000;

const firingAt = { firing: repeatAt, ok: firstAt, recovered: nextIncidentAt };

it.effect(
  "walks every alarm phase and distinguishes a new incident from a repeat",
  () =>
    Effect.gen(function* alarmPaths() {
      expect(Object.keys(alarmMachine.states).toSorted()).toEqual(phases);
      expect(emptyAlarm).toEqual({
        context: { lastSent: -1, severity: "warn", since: 0 },
        value: "ok",
      });
      const observed = new Set<string>();

      const walkAlarm = testPaths<typeof alarmMachine>;

      const { coverage } = yield* Effect.promise(
        walkAlarm.bind(undefined, alarmMachine, {
          cases: {
            firing: ({ value }) => [
              {
                now: firingAt[value],
                renotifyMs,
                severity: "warn" as const,
              },
            ],
            ok: [{ now: recoveredAt }],
          },
          checkUnhandled: { ok: true },
          limit: 16,
          pathGenerator: "edges",
          reachable: phases,
          serializeState: ({ value }) => value,
          sut: {
            create() {
              let state = emptyAlarm;

              return {
                read: () => state,
                send(event) {
                  const from = state;
                  const [phase, notice] = ledger[from.value][event.type];
                  const observation = `${from.value}:${event.type}`;

                  expect(
                    alarmMachine.resolveState(from).can(event),
                    observation
                  ).toBe(observation !== "ok:ok");

                  const result = advanceAlarm(
                    from,
                    event.type === "ok"
                      ? { status: "ok" }
                      : {
                          evidence: "fixture warning",
                          severity: event.severity,
                          status: "firing",
                        },
                    event.now,
                    renotifyMs
                  );

                  const context =
                    notice === "fire"
                      ? {
                          lastSent: event.now,
                          severity: "warn",
                          since: event.now,
                        }
                      : from.context;

                  expect(result, observation).toEqual({
                    notice,
                    state: { context, value: phase },
                  });
                  observed.add(observation);
                  ({ state } = result);
                },
              };
            },
            projectModel: ({ context, value }) => ({ context, value }),
          },
        })
      );

      assertTestCoverage(coverage, {
        stateNodes: 1,
        sutComparisons: 7,
        transitions: 1,
        unknown: "fail",
      });
      expect(coverage.transitions.covered).toHaveLength(5);
      expect([...observed].toSorted()).toEqual(
        Object.entries(ledger)
          .flatMap(([phase, events]) =>
            Object.keys(events).map((type) => `${phase}:${type}`)
          )
          .toSorted()
      );
    })
);
