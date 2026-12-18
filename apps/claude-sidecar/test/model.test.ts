import { it } from "@effect/vitest";
import {
  ModelAccess,
  modelGatewayLayer,
} from "@rat-king/agent-runtime/model-access";
import { Arbitrary, ConfigProvider, Effect, Layer, Schema } from "effect";
import { expect } from "vitest";

import { requireModel } from "../src/port.ts";

const approved = ["claude-opus-5-5", "claude-haiku-5-5", "gpt-6.3-astra"];

it.effect.prop(
  "only the three exact cell models pass, always via the loopback sidecar",
  [Arbitrary.schema(Schema.String)],
  ([other]) =>
    Effect.gen(function* policy() {
      for (const model of [
        ...approved,
        other,
        "gpt-6-sol",
        "claude-sonnet-5",
        "claude-fable-5-1",
      ]) {
        const result = yield* requireModel(model).pipe(Effect.result);

        if (!approved.includes(model)) {
          expect(result._tag).toBe("Failure");
          continue;
        }

        expect(result._tag).toBe("Success");

        const access = yield* Effect.service(ModelAccess).pipe(
          Effect.provide(
            modelGatewayLayer().pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    CLAUDE_SIDECAR_BASE_URL: "http://127.0.0.1:18789/v1",
                    CLAUDE_SIDECAR_CREDENTIAL: "fixture-only-loopback-bearer",
                    MODEL_GATEWAY_MODEL: model,
                  })
                )
              )
            )
          )
        );

        expect(access.model).toEqual({
          modelId: model,
          provider: "claude-sidecar",
        });
      }
    })
);
