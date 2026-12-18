// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- Loopback fixture with an explicit HTTP body barrier.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";

import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect, vi } from "vitest";

import { messagesListener } from "../src/messages.ts";

const model = Arbitrary.schema(
  Schema.Literals(["claude-opus-5-5", "claude-haiku-5-5"])
);

const upstream = vi.fn<typeof fetch>();

const fixture = Effect.gen(function* setup() {
  const dir = yield* Effect.promise(
    async () =>
      await mkdtemp(
        path.join(
          await realpath(new URL("..", import.meta.url)),
          ".messages-test-"
        )
      )
  );

  upstream.mockReset();
  vi.stubGlobal("fetch", upstream);
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      vi.unstubAllGlobals();
      await rm(dir, { force: true, recursive: true });
    })
  );
  const file = path.join(dir, "example-model");
  const key = "fixture-only-example-credential";
  yield* Effect.promise(async () => {
    await writeFile(file, key, { mode: 0o400 });
  });
  const issue = yield* messagesListener("https://models.example.invalid", file);

  return { issue, key };
});

const send = (
  baseUrl: string,
  token: string,
  selected: string,
  beforeBody: () => void
) =>
  Effect.callback<{ status: number | undefined; body: string }>((resume) => {
    const fail = (error: Error) => {
      resume(Effect.die(error));
    };

    const req = request(
      `${baseUrl}/v1/messages`,
      {
        headers: { Expect: "100-continue", "x-api-key": token },
        method: "POST",
      },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          resume(Effect.succeed({ body, status: res.statusCode }));
        });
        res.on("error", fail);
      }
    );

    req.on("error", fail);
    req.once("continue", () => {
      beforeBody();
      req.end(JSON.stringify({ model: selected, stream: true }));
    });
    req.flushHeaders();

    return Effect.sync(() => {
      req.destroy();
    });
  });

it.live.prop(
  "revoking during a pending body prevents upstream dispatch",
  [model],
  ([selected]) =>
    Effect.gen(function* revoke() {
      const { issue } = yield* fixture;
      const session = issue(selected);

      const result = yield* send(
        session.baseUrl,
        session.token,
        selected,
        () => {
          session.revoke();
        }
      );

      expect(result.status).toBe(400);
      expect(result.body).toContain("Messages request failed");
      expect(upstream).not.toHaveBeenCalled();
    }),
  { arbitrary: { runs: 4 } }
);

it.live.prop(
  "a success event cannot echo a JSON-escaped gateway key",
  [
    model,
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 25, minimum: 0 }))
    ),
  ],
  ([selected, index]) =>
    Effect.gen(function* escaped() {
      const { issue, key } = yield* fixture;
      const session = issue(selected);
      const escapedKey = `${key.slice(0, index)}\\u${(key.codePointAt(index) ?? 0).toString(16).padStart(4, "0")}${key.slice(index + 1)}`;

      const data = JSON.stringify({
        delta: { text: `prefix ${key} suffix` },
        type: "content_block_delta",
      }).replace(key, escapedKey);

      upstream.mockResolvedValueOnce(
        new Response(
          `event: content_block_delta\ndata: ${data}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
          { headers: { "content-type": "text/event-stream" } }
        )
      );

      const result = yield* send(
        session.baseUrl,
        session.token,
        selected,
        () => {}
      );

      expect(upstream).toHaveBeenCalledOnce();
      expect(result.status).toBe(400);
      expect(result.body).not.toContain(escapedKey);
    }),
  { arbitrary: { runs: 8 } }
);
