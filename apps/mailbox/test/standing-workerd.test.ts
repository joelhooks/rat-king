import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { runWorkerd } from "./workerd.ts";

it.effect(
  "workerd shows a configured desk that was never issued as live after its first lease and after a renewal, to a caller with no operator rights",
  () =>
    Effect.gen(function* exerciseWorker() {
      const desk = yield* identity(
        "did:web:team.desk.pi.ratking-fleet.invalid"
      );

      const reader = yield* identity("did:web:reader.example.invalid");

      const documents = [yield* document(desk), yield* document(reader)];

      expect(
        yield* runWorkerd("standing-worker.ts", {
          DID_DOCUMENTS: JSON.stringify(documents),
          NAME_STATE_VIEWS: "names,retired,snapshot",
          READER: JSON.stringify(reader),
        })
      ).toBe(0);
    })
);
