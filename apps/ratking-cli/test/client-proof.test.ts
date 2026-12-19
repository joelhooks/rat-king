import { it } from "@effect/vitest";
import { ephemeralName } from "@rat-king/ratking-client/directory-view";
import { IssuerError } from "@rat-king/ratking-client/issuer";
import { AgentName } from "@rat-king/ratking-client/name";
import { Schema } from "effect";
import { describe, expect } from "vitest";

import {
  exitCodeOf,
  proofNames,
  recheckFailure,
  scrubbedEnvironment,
} from "../src/client-proof.ts";

it.prop(
  "an authenticated recheck fails as mailbox-unavailable only when the issuer never answered; a refusal holds as a proof failure whatever its text",
  [Schema.Boolean, Schema.String],
  ([unreachable, text]) => {
    const failed = recheckFailure(
      new IssuerError({
        reason: `${text} Issuer service is unreachable (HTTP 503)`,
        unreachable,
      })
    );

    expect(failed.class).toBe(unreachable ? "mailbox-unavailable" : "proof");
  }
);

const EnvKey = Schema.Literals([
  "HOME",
  "PATH",
  "RATKING_CONFIG",
  "RAT_KING_SECRET_SOURCE",
  "RATKING_NAME",
  "RATKING_PRINT_NAME",
  "RATKING_SIGNER_FD",
  "RATKING_TURN_OWNER",
  "MUSTER_OWNER_NAME",
]);

describe("client-proof names and environment", () => {
  it.prop(
    "throwaway names are valid, distinct, and hidden from the default directory",
    [Schema.String, Schema.String, Schema.String],
    ([host, tree, nonce]) => {
      const { receiver, sender } = proofNames(host, tree, nonce);

      for (const name of [receiver, sender]) {
        expect(Schema.is(AgentName)(name)).toBe(true);
        expect(ephemeralName(name)).toBe(true);
        expect(name.startsWith("client-proof/canary-")).toBe(true);
      }

      expect(receiver).not.toBe(sender);
    }
  );

  it.prop(
    "the proof never inherits a Pi's name, signer or owner from the environment",
    [Schema.Record(EnvKey, Schema.String)],
    ([env]) => {
      const scrubbed = scrubbedEnvironment(env);

      for (const key of Object.keys(scrubbed)) {
        expect(
          key === "RATKING_CONFIG" ||
            (!key.startsWith("RATKING_") && !key.startsWith("MUSTER_"))
        ).toBe(true);
      }

      for (const key of [
        "HOME",
        "PATH",
        "RATKING_CONFIG",
        "RAT_KING_SECRET_SOURCE",
      ] as const) {
        expect(scrubbed[key]).toBe(env[key]);
      }
    }
  );

  it("exits 0 on ok, 75 when the mailbox is unavailable, 1 otherwise", () => {
    expect(exitCodeOf({ verdict: "ok" })).toBe(0);
    expect(
      exitCodeOf({
        failure: { class: "mailbox-unavailable", detail: "", step: "health" },
        verdict: "fail",
      })
    ).toBe(75);
    expect(
      exitCodeOf({
        failure: { class: "build", detail: "", step: "import" },
        verdict: "fail",
      })
    ).toBe(1);
  });
});
