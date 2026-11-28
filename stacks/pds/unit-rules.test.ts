import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  OriginHost,
  OriginPort,
  ReleaseCommit,
  RotationPublicKey,
  SnapshotRecipient,
  TunnelId,
  UnitPath,
  pdsArtifacts,
} from "./unit.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 65_000, minimum: 1 }));

const alpha = Schema.String.check(Schema.isPattern(/^[a-z]{1,10}$/u));

const hex = (value: number, width: number) =>
  value.toString(16).padStart(width, "0");

const artifacts = (id: number, host: string) =>
  pdsArtifacts({
    commit: hex(id, 40),
    hostname: host,
    port: 2583,
    rotationPublicKey: `02${hex(id, 64)}`,
    snapshotRecipient: `age1${"q".repeat(58)}`,
    tunnel: `00000000-0000-4000-8000-${hex(id, 12)}`,
  });

it.prop(
  "an origin must be a host, never an origin URL with a scheme",
  [alpha],
  ([label]) => {
    const host = `${label}.example.invalid`;
    expect(Schema.is(OriginHost)(host)).toBe(true);
    expect(Schema.is(OriginHost)(`https://${host}`)).toBe(false);
  }
);

it.prop(
  "host label boundaries reject leading and trailing hyphens",
  [alpha],
  ([label]) => {
    expect(Schema.is(OriginHost)(`-${label}.invalid`)).toBe(false);
    expect(Schema.is(OriginHost)(`${label}-.invalid`)).toBe(false);
  }
);

it.prop(
  "a 63-character label is valid, but 64 characters is not",
  [alpha],
  ([label]) => {
    const maximum = label.padEnd(63, "x");
    expect(Schema.is(OriginHost)(`${maximum}.invalid`)).toBe(true);
    expect(Schema.is(OriginHost)(`${maximum}x.invalid`)).toBe(false);
  }
);

it.prop(
  "multiple individually valid host labels still share a total length budget",
  [alpha],
  ([label]) => {
    const prefix = `${label.padEnd(63, "x")}.`.repeat(3);
    expect(Schema.is(OriginHost)(prefix + "a".repeat(61))).toBe(true);
    expect(Schema.is(OriginHost)(prefix + "a".repeat(62))).toBe(false);
  }
);

it.prop(
  "reserved low ports and values outside the TCP range are not valid origin ports",
  [Schema.Int.check(Schema.isBetween({ maximum: 1023, minimum: 1 }))],
  ([port]) => {
    expect(Schema.is(OriginPort)(1024 - port)).toBe(false);
    expect(Schema.is(OriginPort)(65_535 + port)).toBe(false);
  }
);

it.prop(
  "numeric text cannot stand in for the decoded origin port",
  [n],
  ([port]) => {
    expect(Schema.is(OriginPort)(String(port + 1024))).toBe(false);
  }
);

it.prop(
  "a release is pinned by a full commit ID rather than a mutable label or shorthand",
  [n, Schema.Int.check(Schema.isBetween({ maximum: 39, minimum: 4 }))],
  ([id, width]) => {
    expect(Schema.is(ReleaseCommit)(hex(id, 40))).toBe(true);
    expect(Schema.is(ReleaseCommit)(hex(id, 40).slice(-width))).toBe(false);
  }
);

it.prop(
  "an uncompressed SEC1 point does not fit the configured rotation key",
  [n],
  ([id]) => {
    expect(Schema.is(RotationPublicKey)(`04${hex(id, 128)}`)).toBe(false);
    expect(Schema.is(RotationPublicKey)(`04${hex(id, 64)}`)).toBe(false);
  }
);

it.prop(
  "both compressed SEC1 parity prefixes are allowed at exact point width",
  [n, Schema.Literals(["02", "03"])],
  ([id, prefix]) => {
    expect(Schema.is(RotationPublicKey)(`${prefix}${hex(id, 64)}`)).toBe(true);
  }
);

it.prop(
  "a connector identity must be hyphenated UUID text, not a compact UUID",
  [n],
  ([id]) => {
    expect(Schema.is(TunnelId)(`00000000-0000-4000-8000-${hex(id, 12)}`)).toBe(
      true
    );
    expect(Schema.is(TunnelId)(`00000000000040008000${hex(id, 12)}`)).toBe(
      false
    );
  }
);

it.prop(
  "a snapshot recipient uses the lowercase age alphabet and excludes separator lookalikes",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 57, minimum: 0 })),
    Schema.Literals(["I", "b", "i", "o", "1"]),
  ],
  ([index, invalid]) => {
    expect(
      Schema.is(SnapshotRecipient)(
        `age1${"q".repeat(index)}${invalid}${"q".repeat(57 - index)}`
      )
    ).toBe(false);
  }
);

it.prop(
  "the supervisor, backup command and recovery command all use the same pinned release",
  [n, n],
  ([left, gap]) => {
    const host = "fixture.example.invalid";
    const previous = `/opt/rat-king-pds/releases/${hex(left, 40)}/`;
    const current = `/opt/rat-king-pds/releases/${hex(left + gap, 40)}/`;
    const { origin, snapshot } = artifacts(left + gap, host);
    expect(origin.text).toContain(`${current}supervisor.ts`);
    expect(snapshot.text).toContain(`${current}snapshot.ts snapshot`);
    expect(snapshot.text).toContain(`${current}snapshot.ts recover`);
    expect(`${origin.text}\n${snapshot.text}`).not.toContain(previous);
  }
);

it.prop(
  "unit paths accept safe nested release paths but never relative ones",
  [alpha, alpha],
  ([a, b]) => {
    expect(Schema.is(UnitPath)(`/${a}/${b}.service`)).toBe(true);
    expect(Schema.is(UnitPath)(`${a}/${b}.service`)).toBe(false);
  }
);
