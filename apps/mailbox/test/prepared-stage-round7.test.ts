import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  deploymentPayloads,
  preparedDeployment,
} from "../../../stacks/nest/deploy-payloads.ts";
import { mailboxManifest } from "../../../stacks/nest/prepared-manifest.ts";
import type { PreparedFleetPayload } from "../../../stacks/nest/prepared-payload.ts";

const fixture = (worker: string): PreparedFleetPayload => ({
  backup: "fixture backup",
  cli: "fixture cli",
  commit: "a".repeat(40),
  manifest: mailboxManifest,
  restart: "fixture restart",
  version: "1.0.0-fixture",
  worker,
});

it.effect.prop(
  "prepared inputs can reach deployment only when the stage is a mailbox-only fleet",
  [
    Schema.String,
    Schema.Literals(["hosted fleet", "mailbox tenant", "hosted tenant"]),
  ],
  ([worker, stage]) =>
    Effect.gen(function* refusePreparedStage() {
      const selected = deploymentPayloads(
        stage === "hosted fleet",
        stage === "mailbox tenant",
        {},
        fixture(worker)
      );

      const deployment: Effect.Effect<
        Effect.Success<typeof selected>,
        Effect.Error<typeof selected>,
        Effect.Services<typeof selected>
      > = selected;

      const result = yield* deployment.pipe(Effect.result);
      expect(result).toHaveProperty(
        "failure.reason",
        "Prepared payloads require a mailbox-only fleet stage"
      );
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "prepared deployment refuses a variable that cannot be supplied by the signed manifest",
  [Schema.Int, Schema.String],
  ([n, value]) =>
    Effect.gen(function* refuseNewVariable() {
      const payload = fixture("fixture worker");
      const vars = { SERVICE_DID: "fixture", [`EXTRA_${n}`]: value };
      const reason = yield* preparedDeployment(payload, vars).pipe(Effect.flip);
      expect(reason).toMatchObject({
        reason: "ManifestChange: needs legacy ship",
      });
    })
);
