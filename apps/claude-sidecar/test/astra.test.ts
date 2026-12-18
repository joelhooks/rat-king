// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- Local fixture and stubbed host fetch only.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, vi } from "vitest";

import { astraTurn } from "../src/astra.ts";
import { ASTRA, SidecarFailure } from "../src/port.ts";

const splitStream = (data: Uint8Array, split: number) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(data.slice(0, split));
        controller.enqueue(data.slice(split));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );

it.live.prop(
  "Astra posts only Responses, accepts completed SSE across chunks, and discards failure bodies",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 240, minimum: 1 }))
    ),
  ],
  ([split]) =>
    Effect.gen(function* proof() {
      const dir = yield* Effect.promise(
        async () =>
          await mkdtemp(
            path.join(
              await realpath(new URL("..", import.meta.url)),
              ".astra-test-"
            )
          )
      );

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await rm(dir, { force: true, recursive: true });
        })
      );
      const apiKeyFile = path.join(dir, "example-model");
      const fixture = "fixture-invented-credential-only";
      yield* Effect.promise(async () => {
        await writeFile(apiKeyFile, fixture, { mode: 0o400 });
      });

      const run = astraTurn(
        { apiKeyFile, baseUrl: "https://models.example.invalid", sealed: true },
        {
          messages: [{ content: "hello", role: "user" }],
          model: ASTRA,
          stream: true,
        }
      );

      const frame = new TextEncoder().encode(
        `event: response.completed\r\ndata: ${JSON.stringify({ response: { model: ASTRA, output: [{ content: [{ text: "✓", type: "output_text" }], role: "assistant", type: "message" }], status: "completed", usage: { input_tokens: 3, output_tokens: 1 } }, type: "response.completed" })}\r\n\r\n`
      );

      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(splitStream(frame, split))
        .mockResolvedValueOnce(
          new Response("private upstream failure", { status: 403 })
        )
        .mockResolvedValueOnce(
          splitStream(
            new TextEncoder().encode(
              'data: {"type":"response.failed","detail":"private upstream failure"}\n\n'
            ),
            split
          )
        )
        .mockResolvedValueOnce(splitStream(frame.slice(0, -3), split));

      const turn = run.pipe(
        Effect.provideService(FetchHttpClient.Fetch, request)
      );

      expect((yield* turn).text).toBe("✓");
      const [url, init] = request.mock.calls[0] ?? [];
      expect(url instanceof URL ? url.href : url).toBe(
        "https://models.example.invalid/v1/responses"
      );
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${fixture}`
      );

      for (let n = 0; n < 3; n += 1) {
        const failure = yield* Effect.flip(turn);
        expect(failure).toBeInstanceOf(SidecarFailure);
        expect(failure.reason).toBe("Responses request failed");
        expect(JSON.stringify(failure)).not.toMatch(
          /private upstream|fixture-invented/u
        );
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);
