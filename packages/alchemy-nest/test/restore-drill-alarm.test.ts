import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  collectRestoreDrill,
  observeRestoreDrill,
  restoreDrillReading,
} from "../../../stacks/nest/alarm-restore-drill.ts";
import { makeFakeShell } from "../src/fake-shell.ts";
import { HostShell } from "../src/host-shell.ts";
import { localExec } from "../src/local-exec.ts";

const now = Date.parse("2026-01-20T12:00:00Z");

const path = "/srv/example/receipts.jsonl";

const day = 86_400_000;

const passingLine = (age: number, archiveAge = day) => {
  const finishedAt = now - age;

  const archiveId = DateTime.formatIso(
    DateTime.makeUnsafe(finishedAt - archiveAge)
  )
    .replaceAll(/[-:]/gu, "")
    .replace(/Z$/u, "000Z");

  const tree = { bytes: 1, directories: 1, files: 1 };

  const keyProof = {
    admissionEvents: 1,
    duplicateAdmissionEvents: 0,
    eventKeys: 1,
    eventKeysWithoutState: 0,
    mailboxIndex: 0,
    stateKeys: 1,
    stateKeysWithoutEvent: 0,
  };

  return JSON.stringify({
    archiveId: `${archiveId}-${"a".repeat(32)}`,
    error: null,
    finishedAt: DateTime.formatIso(DateTime.makeUnsafe(finishedAt)),
    proofs: {
      health: { commit: "example", version: "example" },
      inventories: { celld: tree, seaweedfs: tree },
      lease: {
        did: "did:web:example.invalid",
        expiresAt: 0,
        generation: 1,
        leaseId: "test-lease",
      },
      mailboxCounts: { events: 1, mailboxes: 2, messages: 1, tolerance: 0 },
      mailboxKeyProofs: [keyProof, keyProof],
      message: {
        messageId: "test-message",
        recipientDid: "did:web:reader.example.invalid",
        senderDid: "did:web:sender.example.invalid",
        seq: 1,
      },
      sha256: "a".repeat(64),
    },
    runId: "b".repeat(32),
    schemaVersion: 1,
    status: "pass",
    teardown: { processesAbsent: true, rootAbsent: true, unitAbsent: true },
  });
};

const fail = JSON.stringify({
  error: "private fixture details",
  finishedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  schemaVersion: 1,
  status: "fail",
});

const read = (contents: string | undefined) =>
  collectRestoreDrill(path, (requested) => {
    expect(requested).toBe(path);

    return Effect.succeed(
      contents === undefined ? undefined : new TextEncoder().encode(contents)
    );
  });

it.effect.prop(
  "accepts a proved restore through eight days and warns after that",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([offset]) =>
    Effect.gen(function* checkAge() {
      for (const delta of [-offset, 0, offset]) {
        const age = 8 * 86_400_000 + delta;

        const fact = yield* read(`${fail}\n${passingLine(age)}\n`);

        expect(restoreDrillReading(fact, now)).toEqual(
          delta > 0
            ? {
                evidence: "no passing restore drill in 8 days",
                severity: "warn",
                status: "firing",
              }
            : { status: "ok" }
        );
      }
    })
);

it.effect(
  "warns on missing receipts and never falls back past a failed or invalid latest record",
  () =>
    Effect.gen(function* newest() {
      for (const [contents, evidence] of [
        [undefined, "no restore drill receipt"],
        [`${passingLine(1000)}\n${fail}\n`, "newest restore drill failed"],
        [
          `${passingLine(1000)}\n${passingLine(0).replace('"rootAbsent":true', '"rootAbsent":false')}\n`,
          "newest restore drill receipt is invalid",
        ],
      ] as const) {
        const fact = yield* read(contents);

        expect(restoreDrillReading(fact, now)).toEqual({
          evidence,
          severity: "warn",
          status: "firing",
        });
      }
    })
);

it.effect(
  "bounds connection acquisition and preserves an unavailable fact on errors",
  () =>
    Effect.gen(function* connection() {
      const offline = Layer.effect(HostShell, Effect.fail("unreachable"));

      expect(yield* observeRestoreDrill(path, offline)).toBe("unavailable");

      const hung = Layer.effect(HostShell, Effect.never);

      const fiber = yield* observeRestoreDrill(path, hung).pipe(
        Effect.forkChild
      );

      yield* TestClock.adjust("10 seconds");

      expect(yield* Fiber.join(fiber)).toBe("unavailable");
    })
);

it.effect(
  "an otherwise fresh pass warns when its archive was over three days old at restore",
  () =>
    Effect.gen(function* staleArchive() {
      const atLimit = yield* read(passingLine(day, 3 * day));

      const pastLimit = yield* read(passingLine(day, 3 * day + 1));

      expect(restoreDrillReading(atLimit, now).status).toBe("ok");

      expect(restoreDrillReading(pastLimit, now)).toEqual({
        evidence: "restore drill passed against an archive over 3 days old",
        severity: "warn",
        status: "firing",
      });
    })
);

it.effect("tolerates five minutes of clock skew, but not more", () =>
  Effect.gen(function* clockSkew() {
    const atLimit = yield* read(passingLine(-300_000));

    const pastLimit = yield* read(passingLine(-300_001));

    expect(restoreDrillReading(atLimit, now).status).toBe("ok");

    expect(restoreDrillReading(pastLimit, now)).toEqual({
      evidence: "newest restore drill receipt is dated in the future",
      severity: "warn",
      status: "firing",
    });
  })
);

it.effect(
  "reads bounded receipt bytes on the mailbox host, even after a large history",
  () =>
    Effect.gen(function* boundedRead() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped();

      const receipt = `${directory}/receipt.jsonl`;

      const { exec } = yield* localExec;

      const { shell } = yield* makeFakeShell();

      const connection = Layer.succeed(HostShell, {
        ...shell,
        exec: (argv) =>
          exec(argv).pipe(
            Effect.tap(({ stdout }) =>
              Effect.sync(() => {
                expect(
                  new TextEncoder().encode(stdout).byteLength
                ).toBeLessThanOrEqual(1024 * 1024);
              })
            )
          ),
      });

      expect(yield* observeRestoreDrill(receipt, connection)).toBe("missing");

      yield* fs.writeFileString(
        receipt,
        `${"x".repeat(9 * 1024 * 1024)}\n${passingLine(0)}\n`
      );

      const fact = yield* observeRestoreDrill(receipt, connection);

      expect(restoreDrillReading(fact, now).status).toBe("ok");

      yield* fs.writeFileString(
        receipt,
        `${"x".repeat(2 * 1024 * 1024)}${passingLine(0)}\n`
      );

      expect(yield* observeRestoreDrill(receipt, connection)).toBe("invalid");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "reads the publication-safe projection of the 11-29 live JSONL receipt",
  () =>
    Effect.gen(function* liveReceipt() {
      const fs = yield* FileSystem.FileSystem;

      const recorded = yield* fs.readFileString(
        new URL("fixtures/restore-drill-20261129.jsonl", import.meta.url)
          .pathname
      );

      const fact = yield* read(recorded);

      expect(
        restoreDrillReading(fact, Date.parse("2026-11-29T13:00:00Z"))
      ).toEqual({ status: "ok" });
    }).pipe(Effect.provide(NodeServices.layer))
);
