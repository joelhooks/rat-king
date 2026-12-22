import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Random, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { AlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import { rememberMailTargets } from "../../../stacks/nest/alarm-stranded.ts";
import { checkWakeHealth } from "../../../stacks/nest/alarm-wake-collector.ts";
import type { WakeTarget } from "../../../stacks/nest/alarm-wakes.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { SecretStore } from "../cli/secrets.ts";

const size = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const named = (kind: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    name: `${kind}-${index}`,
    owner: null,
  }));

const CYCLES = 60;

const until = Effect.fn("Test.until")(function* until(ready: () => boolean) {
  while (!ready()) {
    yield* Effect.yieldNow;
  }
});

it.effect.prop(
  "a mail check that runs out of time keeps every answer it got, always covers configured names, and still reaches every remembered name",
  [
    StageConfig,
    ShipSettings,
    AlarmSettings,
    Schema.Struct({
      empty: size(1, 8),
      missing: size(1, 20),
      seed: Schema.Int,
      waiting: size(16, 24),
    }),
  ],
  ([base, ship, alarm, { empty, missing, seed, waiting }]) =>
    Effect.gen(function* proof() {
      const operator = yield* identity("did:web:operator.invalid");
      const target = yield* identity("did:web:target.invalid");
      const entry = { did: target.did, document: yield* document(target) };
      const listed = [...named("waiting", waiting), ...named("empty", empty)];

      const entries = {
        operator: { did: operator.did, document: yield* document(operator) },
        ...Object.fromEntries(
          ["desk", ...listed.map(({ name }) => name)].map((name) => [
            name,
            entry,
          ])
        ),
      };

      const settings = {
        didTemplate: "did:web:fixture.invalid:{agent}",
        endpoint: "https://mailbox.invalid",
        serviceDid: "did:web:service.invalid",
      };

      let directoryReads = 0;
      let hung = false;
      let asked: string[] = [];

      const fs = FileSystem.layerNoop({
        readFileString: (file) =>
          Effect.sync(() => {
            if (file !== "/fixture.invalid/directory.json") {
              return JSON.stringify(settings);
            }

            directoryReads += 1;

            return JSON.stringify(entries);
          }),
      });

      const http = HttpClient.make((request) =>
        Effect.suspend(() => {
          const name = new URL(request.url).searchParams.get("name") ?? "";
          asked.push(name);

          const mail = {
            id: "2222222222222",
            recordedAt: "1970-01-01T00:00:00.000Z",
            sender: operator.did,
            woke: true,
          };

          return hung
            ? Effect.never
            : Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    complete: true,
                    quietUnacked: 0,
                    retired: false,
                    ...(name.startsWith("waiting")
                      ? { oldestWake: mail }
                      : undefined),
                  })
                )
              ).pipe(Effect.delay("4 seconds"));
        })
      );

      const config = {
        ...base,
        alarm: {
          ...alarm,
          notify: {
            config: "/fixture.invalid/config.json",
            directory: "/fixture.invalid/directory.json",
            secret: alarm.notify.secret,
          },
          wakeTargets: [{ name: "desk", owner: "owner" }],
        },
        runtime: {
          ...base.runtime,
          HOME: "/fixture.invalid",
          RAT_KING_ENDPOINT: settings.endpoint,
          RAT_KING_SERVICE_DID: settings.serviceDid,
        },
        ship,
      };

      const cycle = Effect.fn("Test.cycle")(function* cycle(
        remembered: readonly (typeof WakeTarget.Type)[]
      ) {
        asked = [];
        directoryReads = 0;

        const running = yield* checkWakeHealth(
          config,
          undefined,
          remembered
        ).pipe(Effect.forkChild);

        const step = (requests: number, seconds: number) =>
          until(() => asked.length >= requests).pipe(
            Effect.andThen(TestClock.adjust(`${seconds} seconds`))
          );

        yield* hung
          ? step(4, 15)
          : Effect.all([step(4, 4), step(8, 4), step(12, 4), step(16, 3)]);

        return yield* Fiber.join(running);
      });

      yield* Effect.gen(function* model() {
        let remembered: readonly (typeof WakeTarget.Type)[] = [
          ...listed,
          ...named("missing", missing),
        ];

        for (let pass = 0; pass < CYCLES; pass += 1) {
          const { cut, wakes } = yield* cycle(remembered);
          const seen = wakes ?? [];

          expect(cut).toEqual({
            answered: 12,
            total: new Set(["desk", ...remembered.map(({ name }) => name)])
              .size,
          });

          expect(seen).toHaveLength(12);
          expect(
            seen.find(({ name }) => name === "desk")?.health?.oldestWake
          ).toBeNull();
          expect(seen.map(({ health }) => health)).not.toContain(null);
          expect(directoryReads).toBeLessThanOrEqual(listed.length + 3);
          remembered = rememberMailTargets(remembered, seen);
        }

        expect(new Set(remembered.map(({ name }) => name))).toEqual(
          new Set([
            ...named("waiting", waiting).map(({ name }) => name),
            ...named("missing", missing).map(({ name }) => name),
          ])
        );

        hung = true;
        expect((yield* cycle(remembered)).wakes).toBeNull();
        expect(asked).toContain("desk");
      }).pipe(
        Random.withSeed(seed),
        Effect.provide(fs),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(
          SecretStore,
          SecretStore.of({
            add: () => Effect.void,
            exists: () => Effect.succeed(true),
            lease: () => Effect.succeed(JSON.stringify(operator)),
          })
        ),
        Effect.provide(NodeServices.layer)
      );
    }),
  { arbitrary: { runs: 5 }, timeout: 60_000 }
);
