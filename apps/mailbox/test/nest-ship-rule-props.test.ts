import { it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { expect } from "vitest";

import { integer } from "../../../packages/alchemy-nest/test/nest-rule-generators.ts";
import {
  fleetCelldBinary,
  fleetCelldBuild,
} from "../../../stacks/nest/celld-build.ts";
import { qualifyPlanActions } from "../../../stacks/nest/plan-guard.ts";
import { launchdPlist } from "../../../stacks/nest/ship-command.ts";
import {
  PreparedHolds,
  PreparedRetries,
  RestartSettings,
  Sha,
  ShipCheckpoint,
  ShipReceipt,
  ShipSettings,
} from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";

const size = integer(1, 40);

const hex = Schema.Literals([
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
]);

const shaHex = Schema.Array(hex).check(
  Schema.isMinLength(40),
  Schema.isMaxLength(40)
);

const restart = {
  lock: "/fixture/lock",
  marker: "/fixture/marker",
  unit: "fixture.service",
  units: ["fixture.service"],
};

const ship = {
  bot: "fixture-bot",
  checkpoint: "/fixture/checkpoint",
  intervalSeconds: 1,
  launchd: {
    errorLog: "/fixture/err",
    label: "fixture.ship",
    node: "/fixture/node",
    outputLog: "/fixture/out",
    path: "/fixture/bin",
    pnpm: "/fixture/pnpm",
  },
  notify: {
    directory: "/fixture/directory",
    from: "fixture-ship",
    secret: "fixture-identity",
    to: ["fixture-desk"],
  },
  receipts: "/fixture/receipts",
  releases: "/fixture/releases",
  repository: "fixture/project",
  restart,
  source: "/fixture/source",
};

it.prop(
  "ship accepts arbitrary full lowercase Git object IDs without normalization",
  [shaHex],
  ([digits]) => {
    const sha = digits.join("");
    expect(Schema.decodeUnknownSync(Sha)(sha)).toBe(sha);
  }
);

it.prop(
  "ship refuses abbreviated Git object IDs at any shorter length",
  [integer(0, 39)],
  ([length]) => {
    expect(Schema.is(Sha)("a".repeat(length))).toBe(false);
  }
);

it.prop(
  "ship rejects upper-case object ID digits even inside a full-width SHA",
  [integer(0, 39)],
  ([index]) => {
    expect(
      Schema.is(Sha)(`${"a".repeat(index)}A${"a".repeat(39 - index)}`)
    ).toBe(false);
  }
);

it.prop(
  "restart windows admit all pairs of UTC hours including overnight windows",
  [integer(0, 23), integer(0, 23)],
  ([startHourUTC, endHourUTC]) => {
    const window = { endHourUTC, startHourUTC };
    expect(
      Schema.decodeUnknownSync(RestartSettings)({ ...restart, window }).window
    ).toEqual(window);
  }
);

it.prop(
  "restart windows refuse out-of-range or fractional hours on either edge",
  [size, Schema.Boolean, Schema.Literals(["startHourUTC", "endHourUTC"])],
  ([offset, above, edge]) => {
    const hour = above ? 23 + offset / 2 : -offset / 2;
    expect(
      Schema.is(RestartSettings)({
        ...restart,
        window: { endHourUTC: 23, startHourUTC: 0, [edge]: hour },
      })
    ).toBe(false);
  }
);

it.prop(
  "restart churn budgets count whole positive events",
  [size, Schema.Boolean],
  ([count, fractional]) => {
    expect(
      Schema.is(RestartSettings)({
        ...restart,
        churnLimit: fractional ? count + 0.5 : 1 - count,
      })
    ).toBe(false);
    expect(Schema.is(RestartSettings)({ ...restart, churnLimit: count })).toBe(
      true
    );
  }
);

it.prop(
  "restart notices accept fractional seconds but reject negative delays",
  [size],
  ([count]) => {
    expect(
      Schema.is(RestartSettings)({ ...restart, noticeSeconds: count / 2 })
    ).toBe(true);
    expect(
      Schema.is(RestartSettings)({ ...restart, noticeSeconds: -count / 2 })
    ).toBe(false);
  }
);

it.prop(
  "a restart requires a nonempty list of units even when the watched unit is named",
  [size],
  ([id]) => {
    expect(
      Schema.is(RestartSettings)({
        ...restart,
        unit: `fixture-${id}.service`,
        units: [],
      })
    ).toBe(false);
  }
);

it.prop(
  "ship repositories are owner/project pairs, not URLs, paths, or bare names",
  [size, Schema.Literals(["bare", "url", "nested"])],
  ([id, mode]) => {
    const pair = `fixture/project-${id}`;

    const repository = {
      bare: `project-${id}`,
      nested: `${pair}/branch`,
      url: `https://example.invalid/${pair}`,
    }[mode];

    expect(Schema.is(ShipSettings)({ ...ship, repository: pair })).toBe(true);
    expect(Schema.is(ShipSettings)({ ...ship, repository })).toBe(false);
  }
);

it.prop(
  "ship polling requires a positive integral interval",
  [size, Schema.Boolean],
  ([count, fractional]) => {
    expect(
      Schema.is(ShipSettings)({
        ...ship,
        intervalSeconds: fractional ? count + 0.5 : 1 - count,
      })
    ).toBe(false);
    expect(Schema.is(ShipSettings)({ ...ship, intervalSeconds: count })).toBe(
      true
    );
  }
);

it.prop(
  "release receipts bound persisted stderr to 2048 characters",
  [size, shaHex],
  ([extra, digits]) => {
    const receipt = {
      celldRestarted: null,
      end: 2,
      restartSeconds: null,
      result: "failed",
      sha: digits.join(""),
      start: 1,
    };

    expect(
      Schema.is(ShipReceipt)({ ...receipt, stderrTail: "e".repeat(2048) })
    ).toBe(true);
    expect(
      Schema.is(ShipReceipt)({
        ...receipt,
        stderrTail: "e".repeat(2048 + extra),
      })
    ).toBe(false);
  }
);

it.prop(
  "global is a hold key but never a prepared retry key",
  [size],
  ([seconds]) => {
    expect(
      Schema.decodeUnknownSync(PreparedHolds)({ global: `hold-${seconds}` })
    ).toEqual({ global: `hold-${seconds}` });
    expect(
      Schema.decodeUnknownSync(PreparedRetries)({ global: seconds })
    ).toEqual({});
  }
);

it.prop(
  "an empty checkpoint SHA is allowed but never stands for a short revision",
  [integer(1, 39), Schema.Literals(["deferred", "failed", "successful"])],
  ([length, field]) => {
    const checkpoint = { deferred: "", failed: "", successful: "" };
    expect(Schema.is(ShipCheckpoint)(checkpoint)).toBe(true);
    expect(
      Schema.is(ShipCheckpoint)({ ...checkpoint, [field]: "a".repeat(length) })
    ).toBe(false);
  }
);

const configured = (
  config: typeof StageConfig.Type,
  settings: typeof ship = ship
) => ({ ...config, ship: Schema.decodeUnknownSync(ShipSettings)(settings) });

const programArguments = (plist: string) =>
  plist.split("<key>ProgramArguments</key>")[1]?.split("</array>")[0];

it.prop(
  "launchd keeps Node, the checkout entry point, and the ship verb as separate argv entries",
  [StageConfig, size],
  ([config, id]) => {
    const node = `/fixture/bin ${id}/node`;
    const source = `/fixture/source ${id}`;

    const plist = launchdPlist(
      configured(config, {
        ...ship,
        launchd: { ...ship.launchd, node },
        source,
      }),
      "/fixture/config"
    );

    expect(programArguments(plist)).toBe(
      `<array><string>${node}</string><string>${source}/stacks/nest/cli.ts</string><string>ship</string>`
    );
  }
);

it.prop(
  "ship config paths travel through the launchd environment, not argv",
  [StageConfig, size],
  ([config, id]) => {
    const path = `/fixture/config ${id}.json`;
    const plist = launchdPlist(configured(config), path);
    expect(plist).toContain(
      `<key>RAT_KING_STAGE_CONFIG</key><string>${path}</string>`
    );
    expect(programArguments(plist)).not.toContain(path);
  }
);

it.prop(
  "launchd escapes XML metacharacters in checkout paths without creating argv entries",
  [StageConfig, size],
  ([config, id]) => {
    const source = `/fixture/${id}/&<>"'`;

    const plist = launchdPlist(
      configured(config, { ...ship, source }),
      "/fixture/config"
    );

    expect(programArguments(plist)).toContain(
      `<string>/fixture/${id}/&amp;&lt;&gt;&quot;&apos;/stacks/nest/cli.ts</string>`
    );
    expect(plist).toContain(
      `<key>WorkingDirectory</key><string>/fixture/${id}/&amp;&lt;&gt;&quot;&apos;</string>`
    );
  }
);

it.prop(
  "launchd directs stdout and stderr to separate configured logs",
  [StageConfig, size, size],
  ([config, out, err]) => {
    const launchd = {
      ...ship.launchd,
      errorLog: `/fixture/err-${err}`,
      outputLog: `/fixture/out-${out}`,
    };

    const plist = launchdPlist(
      configured(config, { ...ship, launchd }),
      "/fixture/config"
    );

    expect(plist).toContain(
      `<key>StandardOutPath</key><string>${launchd.outputLog}</string>`
    );
    expect(plist).toContain(
      `<key>StandardErrorPath</key><string>${launchd.errorLog}</string>`
    );
  }
);

it.prop(
  "without ship settings no launchd job is rendered",
  [StageConfig, size],
  ([{ ship: _ship, ...config }, id]) => {
    expect(launchdPlist(config, `/fixture/${id}.json`)).toBe("");
  }
);

const safeRow = Schema.Struct({
  action: Schema.Literals(["create", "update", "noop"]),
  fqn: Schema.String,
  resourceType: Schema.String,
});

const safeRows = Schema.Array(safeRow);

it.effect.prop(
  "non-destructive plans qualify in either custody mode",
  [safeRows, Schema.Boolean],
  ([rows, legacy]) => qualifyPlanActions(rows, legacy)
);

it.effect.prop(
  "a replace anywhere poisons an otherwise qualifying plan",
  [safeRows, safeRow, safeRows, Schema.Boolean],
  ([left, replacement, right, legacy]) =>
    Effect.gen(function* replacementRefusal() {
      const result = yield* Effect.exit(
        qualifyPlanActions(
          [...left, { ...replacement, action: "replace" }, ...right],
          legacy
        )
      );

      expect(Exit.isFailure(result)).toBe(true);
    })
);

it.effect.prop(
  "credential migration qualifies when interleaved with non-destructive actions",
  [
    safeRows,
    safeRows,
    Schema.Literals(["store/access-key", "store/secret-key"]),
  ],
  ([left, right, fqn]) =>
    qualifyPlanActions(
      [
        ...left,
        { action: "delete", fqn, resourceType: "Alchemy.Random" },
        ...right,
      ],
      false
    )
);

it.effect.prop(
  "the credential deletion exception matches resource names exactly, not prefixes",
  [safeRows, size, Schema.Literals(["store/access-key", "store/secret-key"])],
  ([rows, id, name]) =>
    Effect.gen(function* exactResource() {
      const result = yield* Effect.exit(
        qualifyPlanActions(
          [
            ...rows,
            {
              action: "delete",
              fqn: `${name}-${id}`,
              resourceType: "Alchemy.Random",
            },
          ],
          false
        )
      );

      expect(Exit.isFailure(result)).toBe(true);
    })
);

const home = (id: number) => `/home/fixture-${id}`;

it.prop(
  "celld artifact names carry the documented source revision and architecture",
  [size],
  ([id]) => {
    const [project, revision] = fleetCelldBuild.source.split(" ");
    expect(revision).toMatch(/^[a-f0-9]{40}$/u);
    expect(fleetCelldBinary(home(id)).hostSource).toBe(
      `${home(id)}/.local/share/rat-king/artifacts/${project}-${revision?.slice(0, 7)}-x86_64-unknown-linux-gnu.gz`
    );
  }
);

it.prop(
  "celld's compressed bytes and uncompressed member have distinct pinned digests",
  [size, size],
  ([left, right]) => {
    const { hostSource: _leftPath, ...asset } = fleetCelldBinary(home(left));

    const { hostSource: _rightPath, ...relocated } = fleetCelldBinary(
      home(right)
    );

    expect(relocated).toEqual(asset);
    expect(asset.asset.format).toBe("gz");
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(asset.asset.memberSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(asset.asset.memberSha256).not.toBe(asset.sha256);
  }
);
