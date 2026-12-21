import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { generation, reviewPlan, planDigest } from "./review.ts";

it.live.prop(
  "only the approved, non-destructive replica plan applies, once",
  {
    id: Schema.String,
  },
  ({ id }) =>
    Effect.gen(function* guard() {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.makeTempFileScoped();

      const row = {
        action: "update",
        bindings: [{ action: "noop", sid: "MAILBOX" }],
        fqn: id,
        logicalId: "mailbox",
        resourceType: "Cloudflare.Worker",
      } as const;

      const summary = {
        actions: [],
        generations: [generation(id, { status: "created" })],
        resources: [row],
      };

      const context = "standby";
      let applied = 0;

      const apply = () =>
        Effect.sync(() => {
          applied += 1;
        });

      yield* reviewPlan(file, summary, context);
      const expected = yield* fs.readFileString(file);
      const approved = { apply, expected };
      expect(
        yield* Effect.isFailure(
          reviewPlan(
            file,
            { ...summary, resources: [{ ...row, action: "noop" }] },
            context,
            approved
          )
        )
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          reviewPlan(file, summary, "rehearsal", approved)
        )
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          reviewPlan(
            file,
            {
              ...summary,
              generations: [generation(id, { status: "updated" })],
            },
            context,
            approved
          )
        )
      ).toBe(true);
      yield* fs.writeFileString(file, "changed");
      const chained = { old: { status: "created" }, status: "created" };
      expect(
        yield* Effect.isFailure(reviewPlan(file, summary, context, approved))
      ).toBe(true);

      for (const unsafe of [
        ...[{ status: "replacing" }, { status: "replaced" }, chained].map(
          (state) => ({ ...summary, generations: [generation(id, state)] })
        ),
        { ...summary, resources: [{ ...row, action: "replace" }] },
        { ...summary, resources: [{ ...row, action: "delete" }] },
        {
          ...summary,
          resources: [
            { ...row, bindings: [{ action: "delete", sid: "MAILBOX" }] },
          ],
        },
        {
          ...summary,
          actions: [
            { action: "delete", actionType: "example", fqn: id, logicalId: id },
          ],
        },
      ] as const) {
        const forged = planDigest(unsafe, context);
        yield* fs.writeFileString(file, forged);
        expect(
          yield* Effect.isFailure(
            reviewPlan(file, unsafe, context, { apply, expected: forged })
          )
        ).toBe(true);
      }

      expect(applied).toBe(0);
      yield* reviewPlan(file, summary, context);
      yield* reviewPlan(file, summary, context, approved);
      expect(
        yield* Effect.isFailure(reviewPlan(file, summary, context, approved))
      ).toBe(true);
      expect(applied).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);
