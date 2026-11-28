import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { emptySnapshot } from "../viewer/feed.ts";
import { content } from "../viewer/page.ts";
import type { Message, Project } from "../viewer/view.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 800, minimum: 1 }));

const msg = (
  key: number,
  changes: Partial<Extract<Message, { mode: "signed" }>> = {}
): Extract<Message, { mode: "signed" }> => ({
  addressed: new Set(),
  body: `body-${key}`,
  id: `mail-${key}`,
  key,
  mode: "signed",
  payload: undefined,
  recipients: new Set(["reader"]),
  sender: "sender",
  senderName: undefined,
  time: "2026-10-06T00:00:00Z",
  ...changes,
});

const thread = (message: Message, answered?: boolean) => ({
  asks: answered === undefined ? [] : [{ answered, message }],
  key: message.key,
  messages: [message],
});

const screen = (
  projects: readonly Project[],
  query: Record<string, string> = {}
) => content({ ...emptySnapshot, projects }, new URLSearchParams(query));

it.prop(
  "an explicit unavailable thread does not silently select an unrelated default thread",
  [n, n],
  ([key, offset]) => {
    const html = screen([{ name: "fixture", threads: [thread(msg(key))] }], {
      thread: String(key + offset),
    });

    expect(html).toContain("Thread is outside this view.");
    expect(html).not.toContain(`<article class="message" id="message-${key}"`);
  }
);

it.prop(
  "an unknown project chooses the first visible project without creating a fictitious filter result",
  [n],
  ([i]) => {
    const html = screen(
      [
        { name: `first-${i}`, threads: [thread(msg(i))] },
        { name: `second-${i}`, threads: [thread(msg(i + 1))] },
      ],
      { project: `missing-${i}` }
    );

    expect(html).toContain(`<h1>first-${i}</h1>`);
    expect(html).toContain(`id="message-${i}"`);
    expect(html).not.toContain(`id="message-${i + 1}"`);
  }
);

it.prop(
  "pending and answered views each exclude the other state and unasked threads",
  [n, Schema.Boolean],
  ([key, answered]) => {
    const threads = [
      thread(msg(key), true),
      thread(msg(key + 1), false),
      thread(msg(key + 2)),
    ];

    const html = screen([{ name: "fixture", threads }], {
      filter: answered ? "Answered" : "Pending",
    });

    expect(html).toContain(`id="message-${answered ? key : key + 1}"`);
    expect(html).not.toContain(`id="message-${answered ? key + 1 : key}"`);
    expect(html).toContain("1 threads");
  }
);

it.prop(
  "an invalid filter keeps the whole thread list and does not exclude messages without asks",
  [n],
  ([key]) => {
    const html = screen(
      [
        {
          name: "fixture",
          threads: [thread(msg(key)), thread(msg(key + 1), true)],
        },
      ],
      { filter: `not-a-filter-${key}` }
    );

    expect(html).toContain("2 threads");
    expect(html).toContain(`id="message-${key}"`);
  }
);

it.prop(
  "detail puts the summary ahead of the body heading and caps it at 160 characters",
  [n],
  ([key]) => {
    const summary = `fixture${key} ${"H".repeat(170)}`;

    const message = msg(key, {
      payload: { body: "body first line", from: "alpha/fixture", summary },
    });

    const html = screen([{ name: "fixture", threads: [thread(message)] }]);
    expect(html).toContain(`<h2>${summary.slice(0, 160)}</h2>`);
    expect(html).not.toContain("<h2>body first line</h2>");
  }
);

it.prop(
  "message-body and project text are escaped as text while navigation parameters stay encoded",
  [n, Schema.Literals(["<", ">", "&", '"', "'"])],
  ([key, symbol]) => {
    const name = `fixture${symbol}${key}`;
    const message = msg(key, { body: `visible${symbol}bytes` });
    const html = screen([{ name, threads: [thread(message)] }]);
    expect(html).not.toContain(`<h1>${name}</h1>`);
    expect(html).not.toContain(`<p class="body">visible${symbol}bytes</p>`);
    expect(html).toContain(
      `project=${encodeURIComponent(name).replaceAll("'", "%27")}`
    );
  }
);

it.prop(
  "a parent only links locally when it appears before the reply in the observed thread",
  [n, Schema.Boolean],
  ([key, earlier]) => {
    const parent = msg(earlier ? key : key + 2);

    const reply = msg(key + 1, {
      payload: { body: "reply", from: "fixture/replier", replyTo: parent.id },
    });

    const html = screen([
      {
        name: "fixture",
        threads: [{ asks: [], key, messages: [parent, reply] }],
      },
    ]);

    expect(
      html.includes(`<a href="#message-${parent.key}">${parent.id}</a>`)
    ).toBe(earlier);
    expect(html.includes(`${parent.id} (outside this thread view)`)).toBe(
      !earlier
    );
  }
);

it.prop(
  "wake labels separate data, quiet text, and ordinary messages",
  [n, Schema.Literals(["data", "message", "ask"]), Schema.Boolean],
  ([key, kind, quiet]) => {
    const payload = { body: "fixture", from: "fixture/name", kind };

    const message = msg(key, {
      payload: quiet ? { ...payload, quiet: true } : payload,
    });

    const html = screen([{ name: "fixture", threads: [thread(message)] }]);
    let expected = quiet ? "Quiet intent" : "Wake intent";

    if (kind === "data") {
      expected = "Data · no wake intent";
    }

    expect(html).toContain(expected);
  }
);
