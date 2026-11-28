import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { ChatRequest, requireModel, userText } from "../src/port.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const request = (messages: ChatRequest["messages"]) => ({
  messages,
  model: "claude-opus-5-5",
  stream: true as const,
});

const tool = (name: string) => ({
  function: {
    name,
    parameters: {
      properties: { a: { minimum: 1, type: "integer" } },
      required: ["a"],
      type: "object",
    },
  },
  type: "function" as const,
});

it.prop(
  "sidecar prompt includes user messages in order but never system, developer, assistant, or tool text",
  [count, count],
  ([first, second]) => {
    const chat = request([
      { content: `system-${first}`, role: "system" },
      { content: `user-${first}`, role: "user" },
      { content: `developer-${second}`, role: "developer" },
      { content: `assistant-${first}`, role: "assistant" },
      { content: `tool-${second}`, role: "tool" },
      { content: `user-${second}`, role: "user" },
    ]);

    expect(userText(chat)).toBe(`user-${first}\n\nuser-${second}`);
  }
);

it.prop(
  "null or omitted user content cannot become a literal null or undefined prompt",
  [count, Schema.Boolean],
  ([n, explicitNull]) => {
    const empty = explicitNull
      ? { content: null, role: "user" as const }
      : { role: "user" as const };

    const chat = request([empty, { content: `user-${n}`, role: "user" }]);
    expect(userText(chat)).toBe(`\n\nuser-${n}`);
  }
);

it.prop(
  "only literal streaming true is accepted; false and truthy values do not coerce",
  [count, Schema.Literals([false, "true", 1])],
  ([n, stream]) => {
    const chat = request([{ content: `prompt-${n}`, role: "user" }]);
    expect(Schema.is(ChatRequest)({ ...chat, stream })).toBe(false);
  }
);

it.prop(
  "streaming must be requested explicitly; a model and messages alone are not enough",
  [count],
  ([n]) => {
    expect(
      Schema.is(ChatRequest)({
        messages: [{ content: `prompt-${n}`, role: "user" }],
        model: "claude-opus-5-5",
      })
    ).toBe(false);
  }
);

it.prop(
  "an unsupported role rejects an entire valid message batch instead of disappearing",
  [count, Schema.Literals(["User", "function", "agent"])],
  ([n, role]) => {
    const chat = request([{ content: `prompt-${n}`, role: "user" }]);
    expect(
      Schema.is(ChatRequest)({
        ...chat,
        messages: [...chat.messages, { content: "extra", role }],
      })
    ).toBe(false);
  }
);

it.prop(
  "tool argument JSON is retained as a string, including whitespace",
  [count, count],
  ([n, pad]) => {
    const call = {
      function: {
        arguments: `{${" ".repeat(pad)}"a":${n}}`,
        name: `fixture-add-${n}`,
      },
      id: `fixture-call-${n}`,
      type: "function" as const,
    };

    const chat = request([{ role: "assistant", tool_calls: [call] }]);
    expect(
      Schema.decodeUnknownSync(ChatRequest)(chat).messages[0]?.tool_calls
    ).toEqual([call]);
  }
);

it.prop(
  "tool call arguments given as a decoded object do not cross the wire boundary",
  [count],
  ([n]) => {
    const malformed = {
      function: { arguments: { a: n }, name: `fixture-${n}` },
      id: "fixture-id",
      type: "function",
    };

    expect(
      Schema.is(ChatRequest)({
        ...request([]),
        messages: [{ role: "assistant", tool_calls: [malformed] }],
      })
    ).toBe(false);
  }
);

it.prop(
  "nested tool parameter contracts survive sidecar decoding unchanged",
  [count, count],
  ([n, minimum]) => {
    const declared = {
      ...tool(`fixture-${n}`),
      function: {
        name: `fixture-${n}`,
        parameters: {
          additionalProperties: false,
          properties: { a: { minimum, type: "integer" } },
          required: ["a"],
          type: "object",
        },
      },
    };

    expect(
      Schema.decodeUnknownSync(ChatRequest)({
        ...request([]),
        tools: [declared],
      }).tools
    ).toEqual([declared]);
  }
);

it.prop(
  "non-function tool declarations are rejected even beside a valid function",
  [count, Schema.Literals(["mcp", "tool", "computer"])],
  ([n, type]) => {
    const declared = tool(`fixture-${n}`);
    expect(
      Schema.is(ChatRequest)({
        ...request([]),
        tools: [declared, { ...declared, type }],
      })
    ).toBe(false);
  }
);

it.prop(
  "tool results preserve their call correlation without entering the user prompt",
  [count, count],
  ([call, value]) => {
    const result = {
      content: JSON.stringify({ value }),
      role: "tool" as const,
      tool_call_id: `fixture-call-${call}`,
    };

    const decoded = Schema.decodeUnknownSync(ChatRequest)(request([result]));
    expect(decoded.messages).toEqual([result]);
    expect(userText(decoded)).toBe("");
  }
);

it.effect.prop(
  "model matching is exact and does not trim, case-fold, or accept prefixes",
  [count, Schema.Literals(["suffix", "space", "upper"])],
  ([n, variant]) =>
    Effect.gen(function* strictModel() {
      const model = {
        space: " claude-opus-5-5",
        suffix: `claude-opus-5-5-${n}`,
        upper: "CLAUDE-OPUS-5-5",
      }[variant];

      const error = yield* Effect.flip(requireModel(model));
      expect(error.reason).toBe("Unsupported model");
    })
);
