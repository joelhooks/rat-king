import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { saveAlarmJournal } from "../../../stacks/nest/alarm-journal.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { collectDigestWaitingMail } from "../../../stacks/nest/digest-mail-collector.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const NOW = Date.parse("2026-01-01T05:00:00.000Z");

const size = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

it.effect.prop(
  "the digest says what its mail check could not read, and counts abandoned mailboxes only when every host's readers were read",
  {
    base: StageConfig,
    check: Schema.Literals(["answered", "broken", "hung"]),
    heartbeats: Schema.Literals(["off", "readable", "unreadable"]),
    listed: size(5, 8),
    refused: size(0, 3),
    ship: ShipSettings,
    unlisted: size(0, 3),
  },
  ({ base, check, heartbeats, listed, refused, ship, unlisted }) =>
    Effect.gen(function* digestLines() {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      let requests = 0;

      const origin = yield* localServer((request, response) => {
        requests += 1;

        if (check === "hung") {
          return;
        }

        const name = new URL(
          request.url ?? "/",
          "http://fixture.invalid"
        ).searchParams.get("name");

        const index = Number(name?.slice("desk-".length));

        response.writeHead(index < refused ? 403 : 200, {
          "content-type": "application/json",
        });
        response.end(
          JSON.stringify({
            complete: true,
            oldestWake: {
              id: "2222222222222",
              recordedAt: "2026-01-01T00:00:00.000Z",
              sender: "did:web:sender.invalid",
              woke: true,
            },
            quietUnacked: 0,
            retired: false,
          })
        );
      });

      const names = Array.from({ length: listed }, (_, at) => `desk-${at}`);
      const others = Array.from({ length: unlisted }, (_, at) => `gone-${at}`);

      const { config, root, state, systemd } = yield* alarmStage(
        base,
        ship,
        origin,
        names
      );

      yield* saveAlarmJournal(state, {
        ...emptyJournal,
        sources: {
          ...emptyJournal.sources,
          wakeTargets: [...names, ...others].map((name) => ({
            name,
            owner: null,
          })),
        },
      });

      if (check === "broken") {
        yield* fs.writeFileString(`${root}/directory.json`, "{broken");
      }

      const readers = `${root}/readers`;
      yield* fs.makeDirectory(readers);

      const running = yield* collectDigestWaitingMail({
        ...config,
        alarm: {
          ...config.alarm,
          ...(heartbeats === "off"
            ? undefined
            : { readerHeartbeats: [{ dir: readers, host: "host-invalid" }] }),
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            heartbeats === "unreadable" && path.endsWith("reader-heartbeats.py")
              ? fs.readFileString(`${root}/absent`)
              : fs.readFileString(path, encoding),
        }),
        Effect.provide(systemd),
        Effect.forkScoped
      );

      if (check === "hung") {
        yield* TestClock.withLive(Effect.sleep("5 millis")).pipe(
          Effect.repeat({ until: () => requests >= 4 })
        );
        yield* TestClock.adjust("15 seconds");
      }

      const total = listed + unlisted;
      const unread = refused + unlisted;

      const note =
        unlisted === 0 ? "" : ` (${unlisted} not in the alarm's directory)`;

      const expected = {
        answered: [
          ...(unread === 0
            ? []
            : [
                `mail check could not read ${unread} of ${total} mailboxes${note}`,
              ]),
          ...(heartbeats === "readable"
            ? [`abandoned mailboxes: ${listed - refused} (oldest 5h)`]
            : []),
        ],
        broken: ["mail check failed, so waiting mail may be missing here"],
        hung: [
          `mail check cut short: read 0 of ${total} mailboxes, so waiting mail may be missing here`,
        ],
      };

      expect(yield* Fiber.join(running)).toEqual(expected[check]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);
