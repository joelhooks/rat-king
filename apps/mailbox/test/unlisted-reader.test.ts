// @effect-diagnostics asyncFunction:off globalTimers:off -- Vitest loads the file counter before any import can copy node:fs, and a raw Node server answers late.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import * as Health from "@rat-king/lexicon/mailbox.nameHealth";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Waiting from "@rat-king/lexicon/mailbox.waitingState";
import {
  Console,
  DateTime,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import { MINUTE } from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { integer } from "../../../packages/alchemy-nest/test/nest-rule-generators.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { alarmWorker } from "../../../stacks/nest/alarm-command.ts";
import { readAlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import {
  appendTraffic,
  trafficPage,
  trafficDid,
  TrafficOutboxEntry,
} from "../src/traffic-store.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";
import { testStoreFor } from "./helpers.ts";

const { filesIdle } = await vi.hoisted(
  async () => await import("./file-calls.ts")
);

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

const LETTER = "3mxcx45mn7se2";

const MINUTES = 24;

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const HeldLine = Schema.Struct({
  alarm: Schema.Literal("readers-held-mail"),
  held: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      minutes: Schema.Int,
      name: Schema.String,
    })
  ),
  unasked: Schema.Array(Schema.String),
});

const UnlistedLine = Schema.Struct({
  alarm: Schema.Literal("readers-unlisted"),
  readers: Schema.Array(
    Schema.Struct({ name: Schema.String, since: Schema.String })
  ),
});

const readLine = Schema.decodeOption(
  Schema.fromJsonString(Schema.Union([HeldLine, UnlistedLine]))
);

const readSend = Schema.decodeSync(Schema.fromJsonString(Send.Input));

const beats = (names: readonly string[], heldSince: number, now: number) =>
  [
    { kind: "now", now },
    ...names.map((name) => ({
      alive: true,
      kind: "beat",
      text: JSON.stringify({
        generation: 1,
        lastConsumeOk: iso(now),
        lastError: null,
        leaseHeldSince: iso(heldSince),
        leaseUntil: iso(now + MINUTE),
        name,
        pid: 1,
        session: "session",
        startedAt: iso(NOW),
        state: "Live",
        updatedAt: iso(now),
      }),
    })),
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

it.effect.prop(
  "in the running alarm, a reader that the alarm's directory doesn't have yet is looked up on the mail server and named once its letter has waited ten minutes, one check after the lookup finds it at the latest, and in every check from then on, even if it keeps taking a new lease or the alarm restarts and the lookup is slower than everything else; until then every check says it has no address; a missing name is looked up every five minutes, a found one only again after a restart, and one the directory has never; if the server refuses the lookup instead, the check still counts as ok, but its record and one line in the error log say how many lookups failed and since when",
  {
    base: StageConfig,
    crowd: integer(1, 8),
    flaps: Schema.Boolean,
    known: Schema.NullOr(integer(0, 16)),
    refuses: Schema.Boolean,
    restart: integer(1, 23),
    ship: ShipSettings,
    slow: Schema.Boolean,
  },
  ({ base, crowd, flaps, known, refuses, restart, ship, slow }) =>
    Effect.gen(function* proof() {
      yield* TestClock.setTime(NOW);
      const storage = yield* testStoreFor(trafficDid);

      const names = Array.from(
        { length: crowd },
        (_, index) => `late-${index}`
      );

      const rows = yield* Effect.all(
        names.map((name) =>
          Effect.gen(function* row() {
            const who = yield* identity(`did:web:${name}.invalid`);

            return { did: who.did, document: yield* document(who), name };
          })
        )
      );

      const lookups: string[] = [];
      let serving = false;
      let clock = NOW;

      const answer = (path: string, params: URLSearchParams) => {
        if (path === Waiting.Method.path) {
          return { state: "waiting" };
        }

        if (path === Health.Method.path) {
          return {
            complete: true,
            lease: {
              expiresAt: iso(clock + MINUTE),
              generation: 1,
              holder: "session",
            },
            ...(params.get("name") === "late-0"
              ? { oldestUndeliveredAt: iso(NOW) }
              : undefined),
            quietUnacked: 0,
            retired: false,
          };
        }

        if (path !== ListNames.Method.path) {
          return null;
        }

        const wanted = params.get("match") ?? "";
        lookups.push(wanted);

        if (refuses && !serving && wanted === "late-0") {
          return null;
        }

        return {
          names: rows.filter(
            ({ name }) => name === wanted && (serving || name !== "late-0")
          ),
        };
      };

      const origin = yield* localServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://fixture.invalid");

        const reply = (status: number, body: string) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(body);
        };

        if (url.pathname === Send.Method.path) {
          let text = "";

          request.on("data", (chunk: Buffer) => {
            text += chunk.toString();
          });
          request.on("end", () => {
            const { aad } = readSend(text).envelope;

            reply(
              200,
              JSON.stringify({
                receipt: {
                  message: {
                    messageId: aad.messageId,
                    senderDid: aad.senderDid,
                  },
                  recipientDid: aad.recipientDid,
                  seq: 1,
                  state: "accepted",
                },
              })
            );
          });

          return;
        }

        try {
          if (url.pathname === Traffic.Method.path) {
            const params = url.searchParams;

            const result = trafficPage(
              storage.sql,
              {
                cursor: params.get("cursor") ?? "0",
                limit: Number(params.get("limit")),
                window: params.get("window") === "true",
              },
              false
            );

            reply(result.status, result.body);

            return;
          }

          const body = answer(url.pathname, url.searchParams);

          const send = () => {
            reply(body === null ? 403 : 200, JSON.stringify(body ?? {}));
          };

          if (slow && url.pathname === ListNames.Method.path) {
            setTimeout(send, 40);
          } else {
            send();
          }
        } catch {
          reply(400, JSON.stringify({ error: "InvalidCursor" }));
        }
      });

      const { config, root, state, systemd } = yield* alarmStage(
        base,
        ship,
        origin,
        ["desk-0"]
      );

      const fs = yield* FileSystem.FileSystem;
      const file = `${root}/readers.jsonl`;

      const beat = Effect.fn("Test.beat")(function* beat(now: number) {
        yield* fs.writeFileString(
          file,
          beats(["desk-0", ...names], flaps ? now : NOW, now)
        );
        yield* fs.utimes(file, now / 1000, now / 1000);
      });

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );

      const faults: string[] = [];

      yield* Effect.addFinalizer((exit) =>
        Exit.isFailure(exit)
          ? Console.error(
              ["The alarm's own error lines:", ...faults].join("\n")
            ).pipe(Effect.provideService(Console.Console, console))
          : Effect.void
      );

      const lines: string[] = [];
      serving = known === 0;
      yield* beat(NOW);

      const start = alarmWorker(
        {
          ...config,
          alarm: {
            ...config.alarm,
            mailboxFeed: true,
            readerHeartbeats: [{ file, host: "host-a" }],
            readersHeldMail: "print",
            readersLeasedOnly: true,
          },
        },
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null),
        undefined,
        Effect.succeed(200)
      ).pipe(
        Effect.provide(systemd),
        Effect.provideService(Console.Console, {
          ...console,
          error: (line: string) => {
            faults.push(`${iso(clock)} ${line}`);
          },
          info: () => {},
          log: (line: string) => {
            lines.push(line);
          },
        }),
        Effect.forkScoped
      );

      let worker = yield* start;

      const checked = (now: number) =>
        TestClock.withLive(Effect.sleep("5 millis")).pipe(
          Effect.andThen(readAlarmHeartbeat(state)),
          Effect.repeat({
            until: (heartbeat) =>
              heartbeat?.at === now || worker.pollUnsafe() !== undefined,
          }),
          Effect.andThen(filesIdle)
        );

      const asked = new Map<string, number>();
      let found = false;
      let answered = Number.POSITIVE_INFINITY;

      for (let minute = 0; minute < MINUTES; minute += 1) {
        if (minute > 0) {
          clock = NOW + minute * MINUTE;
          serving = known !== null && minute >= known;
          lookups.length = 0;
          lines.length = 0;
          yield* beat(clock);

          if (minute === restart) {
            yield* Fiber.interrupt(worker);
            yield* TestClock.setTime(clock);
            worker = yield* start;
          } else {
            yield* TestClock.setTime(clock);
          }
        }

        yield* checked(clock);
        expect(worker.pollUnsafe()).toBeUndefined();

        if (minute === restart) {
          asked.clear();
          found = false;
        }

        const missing: readonly string[] = found ? [] : ["late-0"];

        const due: readonly string[] = names.filter((name) => {
          const last = asked.get(name);

          return (
            last === undefined || (missing.includes(name) && minute - last >= 5)
          );
        });

        expect(lookups.toSorted()).toEqual(due);

        for (const name of due) {
          asked.set(name, minute);
        }

        found ||= serving && due.includes("late-0");

        const failing = refuses && !found;
        const stamp = iso(clock);

        expect(yield* readAlarmHeartbeat(state)).toEqual({
          at: clock,
          consecutiveFailures: 0,
          outcome: "ok",
          ...(failing
            ? { failedLookups: { failed: 1, of: crowd, since: NOW } }
            : undefined),
        });
        expect(
          faults.filter(
            (line) =>
              line.startsWith(stamp) && line.includes("reader-lookups-failed")
          )
        ).toEqual(
          failing
            ? [
                `${stamp} ${JSON.stringify({
                  alarm: "reader-lookups-failed",
                  failed: 1,
                  kinds: ["refused"],
                  of: crowd,
                })}`,
              ]
            : []
        );

        const printed = lines.flatMap((line) => Option.toArray(readLine(line)));

        expect(
          printed.filter((line) => line.alarm === "readers-unlisted")
        ).toEqual(
          found
            ? []
            : [
                {
                  alarm: "readers-unlisted",
                  readers: [{ name: "late-0", since: iso(NOW) }],
                },
              ]
        );

        expect(
          printed.flatMap((line) =>
            line.alarm === "readers-held-mail" ? line.held : []
          )
        ).toEqual(
          minute > answered
            ? [{ host: "host-a", minutes: minute, name: "late-0" }]
            : []
        );

        if (found && minute >= 10) {
          answered = Math.min(answered, minute);
        }

        if (minute === 0) {
          appendTraffic(storage.sql, [
            yield* Schema.decodeUnknownEffect(TrafficOutboxEntry)({
              ciphertextSize: 100,
              messageId: LETTER,
              recipientDid: "did:web:late-0.invalid",
              recipientSeq: 1,
              senderDid: "did:web:desk-0.invalid",
              seq: 1,
              state: "accepted",
              time: iso(NOW),
            }),
          ]);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 }, timeout: 180_000 }
);
