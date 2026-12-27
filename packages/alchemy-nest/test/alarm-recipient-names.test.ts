import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { hostedKey } from "../../../stacks/nest/alarm-hosted.ts";
import { alarmRecipients, recipientNames } from "../../../stacks/nest/alarm.ts";
import { settings } from "./maintenance-fixtures.ts";
import { integer } from "./nest-rule-generators.ts";

const Desk = integer(0, 9);

it.prop(
  "the logged names are exactly those the settings can send a notice to",
  [
    Schema.Record(
      Schema.Literals(["celld", "digest", "readers", "ship"]),
      Desk
    ),
    Schema.Array(Desk).check(Schema.isMaxLength(3)),
    Schema.Array(Desk).check(Schema.isMaxLength(3)),
    Schema.NullOr(Desk),
  ],
  ([owners, instances, watched, hosted]) => {
    const config = {
      ...settings,
      ...(hosted === null
        ? undefined
        : { hostedTarget: { name: "hosted", owner: `desk-${hosted}` } }),
      instances: instances.map((desk, index) => ({
        name: `instance-${index}`,
        owner: `desk-${desk}`,
        versionUrl: "https://service.invalid/version",
      })),
      owners: Object.fromEntries(
        Object.entries(owners).map(([key, desk]) => [key, `desk-${desk}`])
      ),
      wakeTargets: watched.map((desk, index) => ({
        name: `box-${index}`,
        owner: `desk-${desk}`,
      })),
    };

    const reached = [
      ...alarmRecipients(config, "celld.down", "critical"),
      ...alarmRecipients(config, "digest.fail", "warn"),
      ...alarmRecipients(config, "readers.stuck", "critical"),
      ...alarmRecipients(config, "ship.failed", "warn"),
      ...alarmRecipients(config, "wake.unacked", "warn"),
      ...alarmRecipients(config, "issuer.broken", "warn"),
      ...alarmRecipients(
        config,
        "instance.down",
        "critical",
        config.instances.map(({ name }) => name)
      ),
      ...config.wakeTargets.map(({ owner }) => owner),
      ...alarmRecipients(config, hostedKey("hosted"), "warn"),
    ];

    expect(recipientNames(config)).toEqual([...new Set(reached)].toSorted());
  }
);
