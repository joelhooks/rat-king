import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { validateRecord } from "../src/agentgraph.ts";
import {
  deskRecordSummary,
  requireDeskEncryption,
} from "../src/desk-encrypt.ts";

const future = "sh.mschf.ratking.desk.future";

it.effect.prop(
  "an unknown desk subtype is refused unencrypted, summarised generically and kept out of the allowlist",
  [Schema.String, Schema.Boolean],
  ([title, explicitFalse]) =>
    Effect.gen(function* unknownSubtype() {
      const unsealed = yield* requireDeskEncryption(
        future,
        explicitFalse ? false : undefined
      ).pipe(Effect.flip);

      expect(unsealed._tag).toBe("DeskRecordNeedsEncrypt");
      expect(deskRecordSummary(future)).toBe("desk future");

      const listed = yield* validateRecord(future, { title }).pipe(Effect.flip);

      expect(listed._tag).toBe("InvalidRecord");
      expect(listed.reason).not.toContain(future);
    })
);
