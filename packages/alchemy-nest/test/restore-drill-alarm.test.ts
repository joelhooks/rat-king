import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  collectRestoreDrill,
  restoreDrillReading,
} from "../../../stacks/nest/alarm-restore-drill.ts";

const now = Date.parse("2026-01-20T12:00:00Z");

const path = "/srv/example/receipts.jsonl";

const passingLine = (age: number) => {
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
    archiveId: `20260101T000000.000000Z-${"a".repeat(32)}`,
    error: null,
    finishedAt: DateTime.formatIso(DateTime.makeUnsafe(now - age)),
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
